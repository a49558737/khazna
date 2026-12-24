FROM node:22-alpine
WORKDIR /app
COPY . .
ENV PORT=7860
ENV DATA_DIR=/tmp/khazna-data
EXPOSE 7860
CMD ["node", "server/server.js"]







