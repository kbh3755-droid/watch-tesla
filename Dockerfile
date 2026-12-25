FROM golang:1.23-alpine AS proxy-builder
RUN apk add --no-cache git
RUN git clone --depth 1 https://github.com/teslamotors/vehicle-command.git /src \
  && cd /src \
  && go build -o /go/bin/tesla-http-proxy ./cmd/tesla-http-proxy

FROM node:20-alpine
RUN apk add --no-cache openssl ca-certificates
WORKDIR /app

COPY --from=proxy-builder /go/bin/tesla-http-proxy /usr/local/bin/tesla-http-proxy
COPY package.json server.mjs start.sh ./
RUN chmod +x start.sh

ENV PORT=10000
EXPOSE 10000

CMD ["./start.sh"]
