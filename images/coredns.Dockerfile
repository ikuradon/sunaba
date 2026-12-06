FROM coredns/coredns@sha256:986f04c2e15e147d00bdd51e8c51bcef3644b13ff806be7d2ff1b261d6dfbae1 AS coredns
FROM alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
COPY --from=coredns /coredns /usr/local/bin/coredns
USER 65532:65532
EXPOSE 53/tcp 53/udp
ENTRYPOINT ["coredns"]
