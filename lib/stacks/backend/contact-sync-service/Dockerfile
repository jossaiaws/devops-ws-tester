FROM public.ecr.aws/docker/library/node:18-alpine

WORKDIR /app

# Amazon RDS CA bundle, so PGSSLMODE=require can verify the database certificate
RUN mkdir -p /app/certs && wget -q -O /app/certs/rds-global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem

COPY package.json ./
RUN npm install --production

COPY server.js ./
COPY src/ ./src/

ENV CODE_VERSION=good
ENV PGSSLMODE=require
ENV NODE_EXTRA_CA_CERTS=/app/certs/rds-global-bundle.pem

EXPOSE 3000

CMD ["node", "server.js"]
