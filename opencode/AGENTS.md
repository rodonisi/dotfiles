# Global Instructions

## Git

- Never commit unless explicitly asked.

## Code

- Favor clarity over cleverness.
- Write the minimum code needed; do not add speculative, unused, or unnecessary code.

## Testing

- Unit tests must test only the public contracts and observable behavior, never implementation details.
- Each unit test should focus on one behavior. Treat "and" in a test name as a signal to consider splitting it.
- Existing tests should not need to be modified when adding new features or fixing bugs. If they do, they are not testing the public contract.
- Follow red-first TDD when writing new tests: run the test, confirm it fails for the expected reason, then make it pass.
- Do not add redundant or unnecessary test cases.
