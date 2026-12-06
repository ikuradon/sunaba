# Adapted from Indigo cmd/tap/Dockerfile at the revision used by build-images.
FROM golang@sha256:fa3d596898d9f126af7c01d14ee7597bab3f39cccf392ef36b69fe77cd681f18 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -p 4 -trimpath -tags timetzdata -o /tap ./cmd/tap

FROM busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
WORKDIR /data
COPY --from=build /tap /
ENV GODEBUG=netdns=go
ENV TZ=Etc/UTC
EXPOSE 2480
CMD ["/tap", "run"]
