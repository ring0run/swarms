FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
ENV CI=true
WORKDIR /opt/swarms
RUN npm install --global pnpm@12.11.2
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm check && pnpm prune --prod

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /opt/swarms
COPY --from=build /opt/swarms/package.json /opt/swarms/LICENSE ./
COPY --from=build /opt/swarms/node_modules node_modules
COPY --from=build /opt/swarms/dist dist
USER node
ENTRYPOINT ["node","dist/cli.js"]
CMD ["--help"]
