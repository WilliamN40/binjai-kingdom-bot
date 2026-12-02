# Claudegram Development Guidelines

## Website Maintenance (MANDATORY)

**ALWAYS update `docs/index.html` when adding features, commands, or contributors.** This is a required step in every PR that changes functionality. Do not commit feature/command changes without the corresponding website update.

### New Features
Add a feature card to the features grid. Use the `data-category` attribute for tab filtering (valid values: `core`, `voice`, `media`, `session`):
```html
<div class="feature-card" data-category="core">
  <div class="feature-icon">[emoji]</div>
  <h3>Feature Name</h3>
  <p>Brief description of what the feature does.</p>
</div>
```

### New Commands
Add a command row to the appropriate category section in the commands grid:
```html
<div class="command-row">
  <code class="command-code">/command &lt;args&gt;</code>
  <span class="command-desc">Description of what the command does</span>
</div>
```

### New Contributors
When a new contributor makes significant contributions (check `git shortlog -sn`), add them to the contributors section:
```html
<a href="https://github.com/username" class="contributor-card" target="_blank">
  <img src="https://github.com/username.png" alt="username" class="contributor-avatar">
  <span class="contributor-name">Display Name</span>
  <span class="contributor-role">Contributor</span>
</a>
```

### Pre-commit Check
Before committing, verify that `docs/index.html` reflects ALL:
- Feature cards for every user-facing feature
- Command rows for every bot command in `src/bot/handlers/command.handler.ts`
- Contributor cards for every contributor with 3+ commits

## Code Style

- TypeScript for all source files
- Functional patterns preferred
- Use existing utilities from `src/utils/` (download, sanitize, file-type)
- Validate external input (URLs, file content) using existing helpers

## Security Checklist

Before committing changes that handle external input:
- [ ] URL protocol validation using `isValidProtocol()` from `src/utils/download.ts`
- [ ] Path sanitization using `sanitizePath()` from `src/utils/sanitize.ts`
- [ ] Error sanitization using `sanitizeError()` before logging
- [ ] File content validation using `isValidImageFile()` for images
- [ ] No tokens or secrets in process arguments (use stdin for curl)

## Deploy Script and Self-Deploy

`deploy/deploy.sh` runs as root on the host. Keep it wrapped in its single `{ ... }` block (bash must have read all of it before a checkout replaces the file), and keep `test/deploy-script.test.ts` passing: it drives the script against a scratch repository with fake `docker`/`sudo`/`systemctl`.

Self-deploys (`/autodeploy on`, the `request_self_deploy` tool) are checked twice: by the bot (`checkAutoDeploy` in `src/secretary/deploy.ts`, via GitHub) and again by the host script (kill switch, daily limit, main ancestry, forward-only, sensitive files, Claude's review of every new commit, pre-flight tests + dry boot, health check with rollback). The review (`src/secretary/deploy-review.ts`) runs through the RUNNING bot (`--review-deploy --repo`, read-only tools fenced to the unpacked new tree); Claude's verdicts live in a root-only folder (`DEPLOY_REVIEW_DIR`, default /var/lib/binjaibot-deploy) the bot cannot write, so it cannot forge a verdict; reject blocks, unsure goes to the owner's card. The owner's "Deploy anyway" reaches the host as `ownerApproved` commits in the bot-written request, the same trust as a manual /deploy (and the pre-flight, dry boot and rollback still run). Never move a host-side check into the bot only. Keep the `BOT_HEALTH_V1` marker and `markStarted()` (health.json), and the `--self-check` mode in `src/index.ts`: the host relies on them. The sensitive-file lists in `deploy.ts` (`SENSITIVE`) and `deploy.sh` (`SENSITIVE_RE`) must stay the same.
