"""Создаёт черновик передачи с техническим состоянием Git; решения дописывает агент."""

import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

# Часовой пояс дат журнала и передач (Москва = +3).
TZ_OFFSET_HOURS = 3
ROOT = Path(__file__).resolve().parents[1]


def git(*args):
    result = subprocess.run(
        ['git', '-c', 'core.quotepath=false', *args],
        cwd=ROOT, text=True, encoding='utf-8', errors='replace', capture_output=True,
    )
    return result.stdout.strip() if result.returncode == 0 else 'not found'


def main():
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
        sys.stderr.reconfigure(encoding='utf-8')
    if len(sys.argv) != 2 or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', sys.argv[1]):
        print('Использование: handoff_state.py <тема-латиницей-через-дефис>', file=sys.stderr)
        raise SystemExit(2)
    topic = sys.argv[1]
    date = datetime.now(timezone(timedelta(hours=TZ_OFFSET_HOURS))).date().isoformat()
    path = ROOT / '.local' / f'handoff-{topic}-{date}.md'
    if path.exists():
        print(f'Файл уже существует: {path}', file=sys.stderr)
        raise SystemExit(1)

    branch = git('branch', '--show-current') or '(no branch)'
    head = git('rev-parse', 'HEAD')
    upstream = git('rev-parse', '@{upstream}')
    status = git('status', '--short', '--untracked-files=all') or 'clean tree'
    commits = git('log', '-5', '--format=%h %s') or 'no commits'
    changed = git('diff', '--name-only', 'HEAD') or 'none'

    markdown = f'''# Handoff: {topic}

## State from Git

- Date: {date}.
- Branch: `{branch}`.
- HEAD: `{head}`.
- Locally known upstream tip: `{upstream}`. This is not the result of a fresh `git fetch`.
- Last commits:

```text
{commits}
```

- Files changed relative to HEAD:

```text
{changed}
```

- Full working tree state; lines may belong to other sessions:

```text
{status}
```

## Sources and decisions

Fill in: links to the card in `.local/tasks.md`, the plan, the owner's decisions (as links, not retold).

## Done in this stage

Fill in: briefly, with this task's own commits.

## Checks

Fill in: what was run on this HEAD and with what result; what was not run and why.

## Next stage and acceptance criteria

Fill in: the assignment, acceptance criteria, required checks, what stays uncovered.

## Questions for the owner

Fill in: open questions (— if none).

## Traps, techniques, frozen

Fill in: traps and techniques found; what is not revisited without a new fact from the code.

## First phrase for the new session

Continue «<card title>»: stage <…>. Handoff — `.local/handoff-{topic}-{date}.md`
'''
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x', encoding='utf-8') as file:
        file.write(markdown)
    print(f'Черновик передачи: {path}')


if __name__ == '__main__':
    main()
