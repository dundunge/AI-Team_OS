#!/usr/bin/env python3
"""把 codex2api 导出的账号 JSON 拆成多个 CODEX_HOME（~/.codex-acc1、~/.codex-acc2 ...）。

用法：python3 -I import_codex2api_accounts.py <导出的json> [--force]
- 每个账号写一份 auth.json（权限 600）和一份最简 config.toml（直连官方，不走网关）。
- 不打印任何 token；已有 auth.json 时不覆盖，除非带 --force。
- 原来的 ~/.codex 不动。
"""
import json
import os
import sys
from pathlib import Path

CONFIG = '''# 直连 OpenAI：不设 model_provider，不走网关 / 中转
cli_auth_credentials_store = "file"
sandbox_mode = "workspace-write"
approval_policy = "never"
'''


def main():
    args = [a for a in sys.argv[1:] if a != '--force']
    force = '--force' in sys.argv[1:]
    if len(args) != 1:
        sys.exit('用法：python3 -I import_codex2api_accounts.py <导出的json> [--force]')
    accounts = json.loads(Path(args[0]).read_text())
    for i, acc in enumerate(accounts, 1):
        home = Path.home() / f'.codex-acc{i}'
        home.mkdir(mode=0o700, exist_ok=True)
        auth = home / 'auth.json'
        if auth.exists() and not force:
            print(f'acc{i}: 已有 auth.json，跳过（要覆盖请加 --force）')
            continue
        data = {
            'OPENAI_API_KEY': None,
            'tokens': {
                'id_token': acc['id_token'],
                'access_token': acc['access_token'],
                'refresh_token': acc['refresh_token'],
                'account_id': acc['account_id'],
            },
            'last_refresh': acc.get('last_refresh'),
        }
        fd = os.open(auth, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f:
            json.dump(data, f, indent=2)
        cfg = home / 'config.toml'
        if not cfg.exists():
            cfg.write_text(CONFIG)
        print(f'acc{i}: 已写入 {home}（{acc.get("plan_type", "?")}，令牌到期 {acc.get("expired", "?")}）')


if __name__ == '__main__':
    main()
