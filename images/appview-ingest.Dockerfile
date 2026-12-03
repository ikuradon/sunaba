ARG BASE_IMAGE=sunaba-appview:675396f349891c9a153a0046d35c86ec7032bc82
FROM ${BASE_IMAGE}
COPY --chown=node:node entrypoints/ ./
