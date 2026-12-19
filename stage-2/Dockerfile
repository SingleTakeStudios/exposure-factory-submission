FROM node:22-slim
WORKDIR /app
COPY server.js ./
ENV DATA_DIR=/data
RUN mkdir -p /data
EXPOSE 8080
CMD ["node", "server.js"]
