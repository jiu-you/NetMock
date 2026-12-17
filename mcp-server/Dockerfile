FROM node:20-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV HOST=0.0.0.0
ENV PORT=3847

EXPOSE 3847

CMD ["node", "src/index.js"]
