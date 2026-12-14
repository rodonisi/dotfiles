# Tools

- Spawn subagents where appropriate.
- Have a reviewer subagent review changes before finishing.

# Code

- Favor clarity over cleverness.
- Write the minimum code needed; do not add speculative, unused, or unnecessary code.

# Git

- Never commit unless explicitly asked.

# Tests

- Unit tests must test only the public contracts and observable behavior, never implementation details.
- Each unit test should be focused on one behavior. Treat “and” in a test name as a signal to consider splitting it.
- Follow red-first TDD when writing tests: run the test, confirm it fails for the expected reason, then make it pass.
