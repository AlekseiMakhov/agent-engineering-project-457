.PHONY: setup start test lint format incidents run corpus corpus-check corpus-collect suite graders judge-worksheet judge judge-report

INPUT ?= var/run-input.json
EVENTS ?=
INCIDENT ?=
SET ?=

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
suite:
	@node --env-file-if-exists=.env src/evals/suite-cli.ts --input $(INPUT) $(ARGS) $(CASE)
graders:
	@node src/evals/graders.ts
judge-worksheet:
	@node src/evals/calibration.ts worksheet $(SET)
judge:
	@node --env-file-if-exists=.env src/evals/calibration.ts judge $(SET)
judge-report:
	@node src/evals/calibration.ts report $(SET)
