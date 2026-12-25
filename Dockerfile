# Stage 1: Build Tesla's official Vehicle Command HTTP Proxy (required for 2026 Model Y Juniper)
FROM golang:1.23-alpine AS proxy-builder
RUN apk add --no-cache git
RUN go install github.com/teslamotors/vehicle-command/cmd/tesla-http-proxy@latest

# Stage 2: Lightweight Node.js + tesla-http-proxy runtime (works on Render/Koyeb/Fly Free tier)
FROM node:20-alpine
RUN apk add --no-cache openssl ca-certificates
WORKDIR /app

COPY --from=proxy-builder /go/bin/tesla-http-proxy /usr/local/bin/tesla-http-proxy
COPY package.json server.mjs start.sh ./
RUN chmod +x start.sh

ENV PORT=10000
EXPOSE 10000

CMD ["./start.sh"]
