FROM node@sha256:0468540aa58203ff9e40c2aab3907c52644ab818af6176b1c70a026137dc92a2
WORKDIR /usr/src/ozone
ENV NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
COPY package.json yarn.lock .yarnrc.yml ./
RUN yarn --immutable
COPY . .
ARG NEXT_PUBLIC_SOCIAL_APP_URL
ARG NEXT_PUBLIC_HANDLE_RESOLVER_URL
ARG NEXT_PUBLIC_PLC_DIRECTORY_URL
ARG NEXT_PUBLIC_OZONE_SERVICE_DID
ARG NEXT_PUBLIC_OZONE_PUBLIC_URL
ARG SUNABA_STAGING_AUDIT
RUN if [ "$SUNABA_STAGING_AUDIT" = 1 ]; then \
      resolver=node_modules/@atproto-labs/did-resolver/dist/methods/plc.js; \
      agent_constants=node_modules/@atproto/api/dist/const.js; \
      grep -Fq 'https://plc.directory/' "$resolver" && \
      { [ "$NEXT_PUBLIC_PLC_DIRECTORY_URL" = https://plc.directory ] || \
        sed -i "s|https://plc\.directory/|$NEXT_PUBLIC_PLC_DIRECTORY_URL/|" "$resolver"; } && \
      grep -Fq 'did:plc:ar7c4by46qjdydhdevvrndac' "$agent_constants" && \
      sed -i "s/did:plc:ar7c4by46qjdydhdevvrndac/$NEXT_PUBLIC_OZONE_SERVICE_DID/" "$agent_constants"; \
    fi && yarn build && rm -rf .next/cache && \
    if [ "$SUNABA_STAGING_AUDIT" = 1 ]; then \
      node audit-staging-ui.mjs ozone-ui "$NEXT_PUBLIC_OZONE_SERVICE_DID" .next; \
    fi
ENV NODE_ENV=production
USER node
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000"]
