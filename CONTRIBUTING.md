# Contributing to LiteDB

Thank you for your interest in contributing to LiteDB! This document outlines how to get started and what we expect from contributions.

- [`docs/architecture.md`](docs/architecture.md) is the map of the code, starting with the safety pipeline every statement goes through.
- [`ROADMAP.md`](ROADMAP.md) lists what is planned, and good first issues.
- Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Development Setup

### Prerequisites

- [Node.js](https://nodejs.org/) 22.5 or later (the MCP server and the self-tests use `node:sqlite`)
- [Rust](https://www.rust-lang.org/tools/install) (latest stable)
- [Docker](https://www.docker.com/) or a local server (optional), to run the PostgreSQL, MySQL, MariaDB, SQL Server and Oracle checks

### Getting Started

1. Fork and clone the repository:

   ```bash
   git clone https://github.com/createdbyadham/LiteDB.git
   cd LiteDB
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Start the development server:

   ```bash
   npm run tauri dev
   ```

### Useful Commands

| Command | Description |
|---------|-------------|
| `npm run dev` | Start Vite dev server (frontend only) |
| `npm run tauri dev` | Start full Tauri desktop app in dev mode |
| `npm run build` | Build the frontend |
| `npm run tauri build` | Build production desktop app |
| `npm run lint` | Run ESLint |
| `npm run typecheck` | Run TypeScript type checking (app, MCP server, evals) |
| `npm run test:unit` | Self-test for the pure helpers |
| `npm run test:servers` | SQL Server and Oracle against a real server: the grid, masking, agents and Undo |
| `npm run mcp:selftest` | The MCP server end to end against a real SQLite file, and MySQL or MariaDB when one is set |
| `npm run eval:selftest` | The Text-to-SQL eval harness, without calling a model |
| `npm run eval:leaderboard -- --model <name>` | Score a local model for [the leaderboard](docs/leaderboard.md) |
| `npm run mcp:mcpb` | Build the Claude Desktop extension |
| `cd src-tauri && cargo test` | Rust tests for the database engines |

The MySQL checks in `test:unit`, `mcp:selftest` and `cargo test` run when
`EVAL_MYSQL_URL` names a server, such as
`docker run -e MYSQL_ROOT_PASSWORD=litedb -e MYSQL_DATABASE=litedb -p 3306:3306 mysql:8.4`
with `EVAL_MYSQL_URL=mysql://root:litedb@127.0.0.1:3306/litedb`. For MariaDB,
run `mariadb:11.4` with `MARIADB_ROOT_PASSWORD` and `MARIADB_DATABASE` and use a
`mariadb://` URL.

`test:servers` and `cargo test` run against SQL Server when `EVAL_MSSQL_URL` is
set, and Oracle when `EVAL_ORACLE_URL` is. Both images are large, and Undo takes
two minutes on each:

```bash
docker run -e ACCEPT_EULA=Y -e MSSQL_SA_PASSWORD=LiteDB-test-1 -p 1433:1433 mcr.microsoft.com/mssql/server:2022-latest
docker run -e ORACLE_PASSWORD=litedb -e APP_USER=litedb -e APP_USER_PASSWORD=litedb -p 1521:1521 gvenzl/oracle-free:slim-faststart
```

with `EVAL_MSSQL_URL=mssql://sa:LiteDB-test-1@127.0.0.1:1433/master`,
`EVAL_ORACLE_URL=oracle://litedb:litedb@127.0.0.1:1521/FREEPDB1`, and, for the
checks that need a second Oracle user,
`EVAL_ORACLE_SYSTEM_URL=oracle://system:litedb@127.0.0.1:1521/FREEPDB1`.
`npm run test:servers -- grid agents` runs only those parts.

The Postgres checks in `test:unit`, `eval:selftest` and `cargo test` run when
`EVAL_POSTGRES_URL` names a server, and `npm run eval:verify -- --dialect postgres`
needs one, such as
`docker run -e POSTGRES_PASSWORD=litedb -e POSTGRES_DB=litedb -p 5432:5432 pgvector/pgvector:pg17`
with `EVAL_POSTGRES_URL=postgres://postgres:litedb@127.0.0.1:5432/litedb`. The
eval fixture drops and rebuilds tables named `customers`, `orders` and the
like, so give them a database of their own and run them one at a time: the
structure editor's checks compare the whole catalog before and after each
change.

## Pull Request Process

1. **Fork** the repository and create a feature branch from `main`:

   ```bash
   git checkout -b feat/my-feature
   ```

2. **Make your changes**, keep PRs focused and reasonably sized.

3. **Verify locally** before opening a PR:

   ```bash
   npm run lint
   npm run typecheck
   npm run test:unit
   npm run mcp:selftest
   npm run build
   ```

   If you changed Rust, also run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` and `cargo test` in `src-tauri`.

4. **Push** your branch and open a Pull Request against `main`.

5. **CI must pass**, all GitHub Actions checks must be green before a PR can be merged. Fix any failures before requesting review.

6. A maintainer will review your PR. Address feedback promptly.

## Conventional Commits

Going forward, all new commits should follow the [Conventional Commits](https://www.conventionalcommits.org/) specification. Existing commit history will not be rewritten, but new work should use these prefixes:

| Prefix | Use for |
|--------|---------|
| `feat:` | New features |
| `fix:` | Bug fixes |
| `docs:` | Documentation changes |
| `chore:` | Maintenance, tooling, dependencies |
| `ci:` | CI/CD configuration |
| `refactor:` | Code changes that neither fix bugs nor add features |
| `test:` | Adding or updating tests |
| `perf:` | Performance improvements |

### Examples

```
feat: add CSV export for query results
fix: resolve PostgreSQL connection timeout on SSL
docs: update vector search setup instructions
chore: bump @tauri-apps/api to 2.10.1
ci: add typecheck step to release workflow
refactor: extract schema introspection into shared module
test: add unit tests for text-to-SQL prompt builder
perf: cache embedding model after first load
```

## Questions?

Open a [GitHub Discussion](https://github.com/createdbyadham/LiteDB/discussions) or file an issue if you're unsure about anything before starting work.
