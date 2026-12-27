.PHONY: setup start test lint format incidents run corpus corpus-check corpus-collect attempt

INPUT ?= var/run-input.json
EVENTS ?=
INCIDENT ?=

setup:
	npm ci
start:
	@node --env-file-if-exists=.env src/main.ts
test:
	node --test 'tests/*.test.ts'
lint:
	npx tsc --noEmit
	npx oxlint .
	npx oxfmt --check .
format:
	npx oxfmt .
incidents:
	@node src/cli.ts --events $(EVENTS) $(ARGS)
run:
	@node --env-file-if-exists=.env src/cli.ts --input $(INPUT) $(if $(EVENTS),--events $(EVENTS) --incident $(INCIDENT)) $(ARGS)
corpus:
	@node src/evals/build.ts
corpus-check:
	@node src/evals/check.ts
corpus-collect:
	@node src/evals/collect.ts
attempt:
	@node --env-file-if-exists=.env src/evals/attempt.ts $(INPUT) $(CASE)
