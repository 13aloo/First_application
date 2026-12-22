# Готовий образ Linux із Node.js 24
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production

# Спершу лише залежності: Docker перевстановить їх, тільки коли зміниться їхній список
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js storage.js ./
COPY public ./public

# Застосунок працює не від root, тому йому потрібна власна тека для даних
RUN mkdir data && chown node:node data
USER node

EXPOSE 3000
CMD ["node", "server.js"]
