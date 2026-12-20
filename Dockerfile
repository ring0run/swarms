FROM node:24-bookworm-slim AS build
ENV CI=true
WORKDIR /opt/swarms
RUN npm install --global pnpm@12.11.2
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm check && pnpm prune --prod

FROM node:24-bookworm-slim
WORKDIR /opt/swarms
COPY --from=build /opt/swarms/package.json ./
COPY --from=build /opt/swarms/node_modules node_modules
COPY --from=build /opt/swarms/dist dist
USER node
ENTRYPOINT ["node","dist/cli.js"]
CMD ["--help"]
