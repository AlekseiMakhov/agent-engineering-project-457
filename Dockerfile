FROM node:26-alpine
# Git и pnpm нужны рабочей копии приложения, make вызывает автопроверка.
RUN apk add --no-cache git make && npm install --global pnpm@12.11.2
# Зависимости приложения ставятся в рабочих копиях без сети, поэтому лежат в образе.
# template это lock-файл шаблона incident-lab, current это версия из репозитория автора.
ENV APP_PNPM_STORE=/opt/incident-pnpm-store
COPY docker/app-deps /tmp/app-deps
RUN for app in /tmp/app-deps/*; do \
      (cd "$app" && pnpm install --frozen-lockfile --ignore-scripts --store-dir "$APP_PNPM_STORE") || exit 1; \
    done && rm -rf /tmp/app-deps
WORKDIR /app
COPY package.json package-lock.json Makefile ./
RUN make setup
COPY . .
ENV HOST=0.0.0.0 PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=10 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["make", "start"]
