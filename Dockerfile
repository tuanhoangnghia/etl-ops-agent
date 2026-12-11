FROM node:20-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
ENV NODE_ENV=production TZ=Asia/Ho_Chi_Minh
CMD ["node", "src/main.js"]
