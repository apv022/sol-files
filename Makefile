.PHONY: check dev
check:
	@test -z "$$(gofmt -l .)"
	go vet ./...
	GOOS=darwin go vet ./...
	go test -race ./...
dev:
	go run ./cmd/files-dev


.PHONY: browser-test
browser-test:
	@set -eu; sdk=$$(go list -m -f '{{.Dir}}' github.com/apv022/sol); \
	tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
	mkdir -p "$$tmp/apps/app"; cp -R ui test "$$tmp/apps/app/"; \
	ln -s "$$sdk/ui" "$$tmp/ui"; ln -s "$$sdk/sdk" "$$tmp/sdk"; \
	go build -o "$$tmp/browser" github.com/apv022/sol/cmd/browsertest; \
	cd "$$tmp"; ./browser apps/app/test apps/app/test/app
