FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY crm ./crm
RUN mkdir /data && chown node /data
USER node
ENV DB_PATH=/data/crm.db
EXPOSE 3000
CMD ["node", "crm/server.js"]
