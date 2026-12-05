FROM node:24-bookworm-slim
WORKDIR /workbench
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build
ENV HOSTNAME=0.0.0.0
EXPOSE 3000
CMD ["npm", "start"]
