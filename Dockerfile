FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-noto-core fonts-noto-extra \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY src.js ./
COPY index.html ./
COPY manifest.webmanifest ./

ENV NODE_ENV=production
ENV PORT=10000
ENV DATA_DIR=/var/data/bongkok-khmer-dub

EXPOSE 10000
CMD ["npm", "start"]