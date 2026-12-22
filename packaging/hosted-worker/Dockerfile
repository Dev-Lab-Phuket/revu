FROM scratch
COPY --chmod=0555 revu-worker /usr/local/bin/revu-worker
USER 65532:65532
WORKDIR /
ENTRYPOINT ["/usr/local/bin/revu-worker"]
