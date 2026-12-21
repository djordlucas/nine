# nine — TypeScript/Node.js port. The Go repo's make targets that still apply,
# wrapped over npm/tsc where the build moved. docker/ and Dockerfile are the
# same as the Go repo's.

.PHONY: all dev build test test-v typecheck webui webui-test webui-check eval eval-replay up down image

all: dev

dev: build

build:
	npm run build

test:
	npm test

test-v:
	npx vitest run --reporter=verbose

typecheck:
	npm run typecheck

webui:
	cd web2 && npm install && npm run build

webui-test:
	cd web2 && npm test

webui-check: webui
	git diff --exit-code web2

eval:
	npm run eval

eval-replay:
	npx vitest run tests/evals/eval.test.ts

up:
	docker build --target runtime -t nine .
	-docker rm -f nine 2>/dev/null
	docker run -d --name nine \
	  -p 8080:8080 \
	  $(NINE_RUN_FLAGS) $(LLM_ENV) $(NINE_ENV) $(NINE_MOUNTS) \
	  -v nine-data:/data \
	  nine
	@echo "nine is up. Web UI and API at http://localhost:8080."

down:
	-docker rm -f nine

image:
	docker build \
	  --target runtime \
	  -t nine .
