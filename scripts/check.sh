#!/usr/bin/env bash
#
# 一键闸门（阶段 5-2）：提交前跑这一条，全绿再提交。
#
#   bash scripts/check.sh
#
# 它做这些事，顺序按「越便宜越先」排：
#   1. Prettier 格式检查
#   2. 文档校验（相对链接、行数上限、环境变量与路由清单漂移）
#   3. 三条 grep 守卫——这三种退化用测试抓不到，但代码里一眼能看出来
#   4. 后端 typecheck + build + 全量测试
#   5. 前端 typecheck（vue-tsc）+ vitest
#   6. 前端 build（打包能过，才算依赖图与样式都完整）
#
# CI（.github/workflows/ci.yml）在 windows-latest 上运行同一脚本，本地与云端共用这一道闸门：
# server 的 postinstall 要 PowerShell 下载 Windows 版 ffmpeg / icloudpd（HEIC 解码与同步的硬依赖），
# Linux runner 上 `npm ci` 会直接失败；所以 CI 用 Windows runner，并缓存 server/vendor 避免每次重下。
# 真需要多人协作或验证分支时，推送/PR 就会自动运行，不用改本地命令。
#
# 注意：脚本只做校验与构建（构建产物在 dist/，已被 gitignore），不改源文件。格式由 Prettier 统一约束，
# 这里放在最前面只做 --check：格式不对时几毫秒就能失败，不必等 typecheck 与构建。
# 本地修格式：`npm run format`（仓库根，不是 server/ 或 web/）。

set -u
cd "$(dirname "$0")/.." || exit 1

FAILED=0
step() { printf '\n\033[1m▸ %s\033[0m\n' "$1"; }
# vitest / vite 的输出带 ANSI 色码（即使重定向也带），grep 之前先剥掉，
# 否则「Tests 27 passed」这种行会因为中间夹着转义序列而永远匹配不上
ansi() { sed -r 's/\x1b\[[0-9;]*[A-Za-z]//g'; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$1"; FAILED=1; }

# ---------------------------------------------------------------- 0. 格式
step "格式：Prettier"
if (npm run format:check --silent >/tmp/plib-check-format.log 2>&1); then
  ok "prettier --check 全仓代码"
else
  bad "格式不一致（在仓库根跑 npm run format 后再提交）："
  grep -E '^\[warn\] ' /tmp/plib-check-format.log | head -10 | sed 's/^/      /'
fi

# ---------------------------------------------------------------- 1. 文档
step "文档：SSOT 校验"
if (npm run docs:check --silent >/tmp/plib-check-docs.log 2>&1); then
  ok "$(tail -1 /tmp/plib-check-docs.log)"
else
  bad "文档校验失败（修复后重跑 npm run docs:check）："
  sed 's/^/      /' /tmp/plib-check-docs.log | head -20
fi

# ---------------------------------------------------------------- 2. grep 守卫
step "守卫：出站口与门面"

# R1 所有 HTTP 必须走 api/http.ts。手写 fetch 会同时丢掉 20s 超时与 401 兜底，
#    漏一处就是「被踢下线后停在一屏失败提示上」。
hits=$(grep -rn 'fetch(' --include='*.ts' --include='*.vue' web/src \
        | grep -v '^web/src/api/http.ts:' \
        | grep -v 'fetchWithTimeout' \
        | grep -v 'XMLHttpRequest' \
        | grep -v '\.test\.ts:' || true)
if [ -n "$hits" ]; then
  bad "有请求绕过了 api/http.ts（会丢超时与 401 兜底）："
  printf '%s\n' "$hits" | sed 's/^/      /'
else
  ok "全部请求都经 api/http.ts"
fi

# R2 组件只能从 api/client 取接口（阶段 4-3 定下的门面）。直接引 api/<域>.ts
#    会让「换客户端实现」时的替换范围从 1 处变成 N 处。
hits=$(grep -rEn "from '\.\./api/[a-zA-Z]+\.js'" --include='*.vue' --include='*.ts' \
        web/src/views web/src/components web/src/stores web/src/composables web/src/router web/src/utils 2>/dev/null \
        | grep -v "api/client\.js" || true)
if [ -n "$hits" ]; then
  bad "有组件绕过了 api/client 门面："
  printf '%s\n' "$hits" | sed 's/^/      /'
else
  ok "组件只经 api/client 取接口"
fi

# R3 删资产行只能经 deleteAssetById。它除了删行还要删 FTS、删缩略图缓存，并清掉
#    指向这一行的重复标记（dup_of）—— 少做最后一步，被标记的那份照片会变成
#    「照片墙看不到、已处理列表也查不到」的隐形行，且没有任何按钮能撤销。
#    这条不变量只能靠「唯一入口」保证，所以裸写 DELETE FROM assets 一律拦下。
hits=$(grep -rn 'DELETE FROM assets' --include='*.ts' server/src \
        | grep -v '^server/src/scanner/reconcile.ts:' \
        | grep -v 'DELETE FROM assets_fts' \
        | grep -v '\.test\.ts:' || true)
if [ -n "$hits" ]; then
  bad "有代码绕过 deleteAssetById 直接删资产行（会漏清 dup_of，留下隐形照片）："
  printf '%s\n' "$hits" | sed 's/^/      /'
else
  ok "删资产行只经 deleteAssetById"
fi

# ---------------------------------------------------------------- 3. 后端
step "后端"
if (cd server && npm run typecheck --silent >/tmp/plib-check-server-tsc.log 2>&1); then
  ok "typecheck"
else
  bad "typecheck 失败："
  tail -20 /tmp/plib-check-server-tsc.log | sed 's/^/      /'
fi

if (cd server && npm run build --silent >/tmp/plib-check-server-build.log 2>&1); then
  ok "build（tsc -p tsconfig.build.json）"
else
  bad "build 失败："
  tail -20 /tmp/plib-check-server-build.log | sed 's/^/      /'
fi

if (cd server && npm test --silent >/tmp/plib-check-server-test.log 2>&1); then
  ok "npm test $(ansi < /tmp/plib-check-server-test.log | grep -E '^(# (tests|pass|fail|skipped)|ℹ (tests|pass|fail|skipped))' | tr '\n' ' ' | tr -s ' ')"
else
  bad "测试失败："
  # Node 26 默认 spec reporter 用 ✖/ℹ，旧版 TAP 用 not ok/#；两种都解析，
  # 否则 CI 日志只剩一句「测试失败」，看不到具体是哪个用例。
  ansi < /tmp/plib-check-server-test.log | grep -E '^(✖|not ok|# (tests|pass|fail|skipped)|ℹ (tests|pass|fail|skipped))' | head -20 | sed 's/^/      /'
  printf '      --- 日志尾部 ---\n'
  ansi < /tmp/plib-check-server-test.log | tail -60 | sed 's/^/      /'
fi

# ---------------------------------------------------------------- 4. 前端
step "前端"
if (cd web && npx vue-tsc -b --force >/tmp/plib-check-web-tsc.log 2>&1); then
  ok "typecheck（vue-tsc -b）"
else
  bad "typecheck 失败："
  tail -20 /tmp/plib-check-web-tsc.log | sed 's/^/      /'
fi

if (cd web && npm test --silent >/tmp/plib-check-web-test.log 2>&1); then
  ok "$(ansi < /tmp/plib-check-web-test.log | grep -E 'Tests +[0-9]+ passed' | tail -1 | sed 's/^ *//')"
else
  bad "vitest 失败："
  ansi < /tmp/plib-check-web-test.log | grep -E 'FAIL|AssertionError|Expected|Received' | head -12 | sed 's/^/      /'
fi

# ---------------------------------------------------------------- 5. 构建
step "构建"
if (cd web && npm run build >/tmp/plib-check-web-build.log 2>&1); then
  ok "$(ansi < /tmp/plib-check-web-build.log | grep -E 'dist/assets/index-.*\.js' | tail -1 | sed 's/^ *//')"
else
  bad "build 失败："
  tail -20 /tmp/plib-check-web-build.log | sed 's/^/      /'
fi

# ---------------------------------------------------------------- 汇总
printf '\n'
if [ "$FAILED" -eq 0 ]; then
  printf '\033[32m全部通过\033[0m\n'
else
  printf '\033[31m有失败项，逐条看上面的 ✗\033[0m\n'
fi
exit "$FAILED"
