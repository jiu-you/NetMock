import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024; // 16 MB

function encodeFrame(opcode, payloadBuffer) {
    const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer || '');
    const length = payload.length;

    let header;
    if (length < 126) {
        header = Buffer.allocUnsafe(2);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = length;
    } else if (length <= 0xffff) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 126;
        header.writeUInt16BE(length, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x80 | (opcode & 0x0f);
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(length), 2);
    }

    return Buffer.concat([header, payload]);
}

export class WebSocketConnection extends EventEmitter {
    constructor(socket, req, options = {}) {
        super();
        this.socket = socket;
        this.req = req;
        this.maxPayload = options.maxPayload || DEFAULT_MAX_PAYLOAD;
        this.readyState = 1; // 1 = OPEN, 2 = CLOSING, 3 = CLOSED
        this._buffer = Buffer.alloc(0);
        this._fragments = [];
        this._fragmentOpcode = null;
        this._fragmentSize = 0;

        socket.on('data', (chunk) => this._onData(chunk));
        socket.on('error', (err) => {
            this.emit('error', err);
            this._finalizeClose(1006, err.message || 'Socket error');
        });
        socket.on('end', () => this._finalizeClose(1006, 'Socket ended'));
        socket.on('close', () => this._finalizeClose(1006, 'Socket closed'));
    }

    send(data) {
        if (this.readyState !== 1) return false;
        try {
            const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
            const opcode = typeof data === 'string' ? 0x1 : 0x2;
            this.socket.write(encodeFrame(opcode, payload));
            return true;
        } catch (err) {
            this.emit('error', err);
            return false;
        }
    }

    ping(data = '') {
        if (this.readyState !== 1) return false;
        try {
            this.socket.write(encodeFrame(0x9, Buffer.from(data)));
            return true;
        } catch (_) {
            return false;
        }
    }

    pong(data = '') {
        if (this.readyState !== 1) return false;
        try {
            this.socket.write(encodeFrame(0xa, Buffer.from(data)));
            return true;
        } catch (_) {
            return false;
        }
    }

    close(code = 1000, reason = '') {
        if (this.readyState >= 2) return;
        this.readyState = 2;
        try {
            const reasonBuf = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
            const body = Buffer.allocUnsafe(2 + reasonBuf.length);
            body.writeUInt16BE(code, 0);
            reasonBuf.copy(body, 2);
            this.socket.write(encodeFrame(0x8, body));
            this.socket.end();
        } catch (_) {
            this.socket.destroy();
        }
        this._finalizeClose(code, reason);
    }

    terminate() {
        this.socket.destroy();
        this._finalizeClose(1006, 'Terminated');
    }

    _finalizeClose(code, reason) {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this._buffer = Buffer.alloc(0);
        this._fragments = [];
        this.emit('close', code, reason);
    }

    _onData(chunk) {
        if (this.readyState >= 2) return;
        this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);

        while (this._buffer.length >= 2) {
            const firstByte = this._buffer[0];
            const secondByte = this._buffer[1];

            const fin = (firstByte & 0x80) !== 0;
            const rsv = firstByte & 0x70;
            const opcode = firstByte & 0x0f;
            const masked = (secondByte & 0x80) !== 0;
            let payloadLen = secondByte & 0x7f;
            let offset = 2;

            if (rsv !== 0) {
                this.close(1002, 'Unsupported RSV bits');
                return;
            }

            if (payloadLen === 126) {
                if (this._buffer.length < 4) return;
                payloadLen = this._buffer.readUInt16BE(2);
                offset = 4;
            } else if (payloadLen === 127) {
                if (this._buffer.length < 10) return;
                const bigLen = this._buffer.readBigUInt64BE(2);
                if (bigLen > BigInt(this.maxPayload)) {
                    this.close(1009, 'Payload too large');
                    return;
                }
                payloadLen = Number(bigLen);
                offset = 10;
            }

            if (payloadLen > this.maxPayload) {
                this.close(1009, 'Payload too large');
                return;
            }

            const maskLen = masked ? 4 : 0;
            const totalFrameLen = offset + maskLen + payloadLen;
            if (this._buffer.length < totalFrameLen) return;

            let maskKey = null;
            if (masked) {
                maskKey = this._buffer.subarray(offset, offset + 4);
                offset += 4;
            }

            const payload = Buffer.allocUnsafe(payloadLen);
            this._buffer.copy(payload, 0, offset, offset + payloadLen);
            this._buffer = this._buffer.subarray(totalFrameLen);

            if (masked && maskKey) {
                for (let i = 0; i < payloadLen; i++) {
                    payload[i] ^= maskKey[i & 3];
                }
            }

            this._handleFrame(fin, opcode, payload);
            if (this.readyState >= 2) return;
        }
    }

    _handleFrame(fin, opcode, payload) {
        // Control frames (may be interleaved between fragmented data frames)
        if (opcode === 0x8) {
            let code = 1000;
            let reason = '';
            if (payload.length >= 2) {
                code = payload.readUInt16BE(0);
                reason = payload.subarray(2).toString('utf8');
            }
            this.close(code, reason);
            return;
        }

        if (opcode === 0x9) {
            this.pong(payload);
            this.emit('ping', payload);
            return;
        }

        if (opcode === 0xa) {
            this.emit('pong', payload);
            return;
        }

        // Data frames
        if (opcode === 0x1 || opcode === 0x2) {
            if (this._fragmentOpcode !== null) {
                this.close(1002, 'Unexpected new data frame before continuation completed');
                return;
            }
            if (fin) {
                this.emit('message', opcode === 0x1 ? payload.toString('utf8') : payload, opcode === 0x2);
            } else {
                this._fragmentOpcode = opcode;
                this._fragments = [payload];
                this._fragmentSize = payload.length;
            }
            return;
        }

        if (opcode === 0x0) {
            if (this._fragmentOpcode === null) {
                this.close(1002, 'Unexpected continuation frame');
                return;
            }
            this._fragmentSize += payload.length;
            if (this._fragmentSize > this.maxPayload) {
                this.close(1009, 'Message too large');
                return;
            }
            this._fragments.push(payload);
            if (fin) {
                const full = Buffer.concat(this._fragments);
                const origOpcode = this._fragmentOpcode;
                this._fragments = [];
                this._fragmentOpcode = null;
                this._fragmentSize = 0;
                this.emit('message', origOpcode === 0x1 ? full.toString('utf8') : full, origOpcode === 0x2);
            }
            return;
        }

        this.close(1002, `Unsupported opcode: ${opcode}`);
    }
}

export function attachWebSocketServer(httpServer, { path = '/ws', maxPayload = DEFAULT_MAX_PAYLOAD, onConnection }) {
    httpServer.on('upgrade', (req, socket, head) => {
        try {
            const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
            if (url.pathname !== path) {
                socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
            }

            const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
            const key = req.headers['sec-websocket-key'];
            if (upgradeHeader !== 'websocket' || !key) {
                socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
                socket.destroy();
                return;
            }

            const acceptKey = crypto
                .createHash('sha1')
                .update(`${key}${WS_MAGIC_GUID}`)
                .digest('base64');

            const responseHeaders = [
                'HTTP/1.1 101 Switching Protocols',
                'Upgrade: websocket',
                'Connection: Upgrade',
                `Sec-WebSocket-Accept: ${acceptKey}`,
                '\r\n'
            ].join('\r\n');

            socket.setNoDelay(true);
            socket.write(responseHeaders);

            const ws = new WebSocketConnection(socket, req, { maxPayload });
            if (head && head.length > 0) {
                ws._onData(head);
            }
            onConnection(ws, req, url);
        } catch (_) {
            socket.destroy();
        }
    });
}
