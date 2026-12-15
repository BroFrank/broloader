#!/usr/bin/env node
// T7.2: сценарий релиза — от непустого «Unreleased» до опубликованного GitHub
// Release. Один сценарий на оба bump-типа (TASKS §1.3): major — 0.8.1 → 1.0.0,
// patch — 0.8.1 → 0.8.2.
//
// CLI:
//   npm run release        # node tools/release.mjs --major
//   npm run release:patch  # node tools/release.mjs --patch
//   npm run release:dry    # node tools/release.mjs --major --dry-run
// Прямой запуск: node tools/release.mjs --major|--patch [--dry-run] [--no-wait] [--branch <имя>]
//
// Шаги (TASKS T7.2):
//   1. проверки (только чтение): чистый git status, ветка main (или явный
//      --branch), тега v<new> нет, origin есть, gh есть, Unreleased непустой;
//   2. ворота: npm run test, build:release, lint:firefox, verify:release;
//   3. --dry-run — напечатать план и выйти: ничего не записано и не
//      отправлено (ворота выше отработали по-настоящему — dist/ в git не
//      попадает, дерево остаётся чистым);
//   4. версия и заметка: nextVersion, archiveRelease (docs/releases/vX.Y.Z.md),
//      updatePackageVersion; коммит «chore(release): vX.Y.Z»;
//   5. аннотированный тег vX.Y.Z, push origin <branch>, push origin vX.Y.Z;
//   6. опрос workflow release.yml по sha тега до завершения; `gh release view`
//      — релиз виден и оба zip-архива на месте;
//   7. только после успеха: resetChangelog, коммит «docs: начать CHANGELOG для
//      следующего релиза», push;
//   8. при провале workflow — CHANGELOG не очищается и печатается инструкция;
//      тег без явного разрешения не удаляется, force-push запрещён (AGENTS §14.4).
//
// --no-wait: шаги 1–5 и инструкции «что смотреть дальше»; сброс CHANGELOG
// остаётся вручную (`node tools/changelog.mjs reset` + коммит).
//
// Модуль импортируется из тестов без побочного эффекта (CLI — под guard'ом,
// как в tools/verify-release.mjs). Чистая часть контракта — parseArgs.

import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  archiveRelease,
  extractUnreleased,
  nextVersion,
  resetChangelog,
  updatePackageVersion,
} from './changelog.mjs';

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));

const DEFAULT_BRANCH = 'main';
const WORKFLOW_FILE = 'release.yml';
const GATES = ['test', 'build:release', 'lint:firefox', 'verify:release'];
const WAIT_TIMEOUT_MS = 20 * 60 * 1000;
const WAIT_POLL_MS = 10_000;
const COMMIT_RELEASE = (tag) => `chore(release): ${tag}`;
const COMMIT_RESET = 'docs: начать CHANGELOG для следующего релиза';
const archiveNames = (version) => [
  `broloader-chrome-v${version}.zip`,
  `broloader-firefox-v${version}.zip`,
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Разбор аргументов CLI: тип bump обязателен, остальное — флаги. */
export function parseArgs(argv) {
  const opts = { kind: null, dryRun: false, noWait: false, branch: DEFAULT_BRANCH };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--major' || arg === '--patch') {
      const kind = arg === '--major' ? 'major' : 'patch';
      if (opts.kind && opts.kind !== kind) throw new Error('Выбери один тип bump: --major или --patch');
      opts.kind = kind;
    } else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-wait') opts.noWait = true;
    else if (arg === '--branch') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--branch требует значение');
      opts.branch = value;
    } else throw new Error(`Неизвестный аргумент: ${arg}`);
  }
  if (!opts.kind) throw new Error('Нужен тип bump: --major или --patch');
  return opts;
}

async function git(args, root) {
  const { stdout } = await execFileAsync('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

function runNpm(script, root) {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', script], { cwd: root, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm run ${script} — код выхода ${code}`));
    });
  });
}

/**
 * Найти и дождаться завершения запуска workflow по sha тега.
 * null — запуск не появился или не завершился за отведённое время.
 */
async function waitForWorkflowRun({ root, sha, timeoutMs, pollMs, say }) {
  const deadline = Date.now() + timeoutMs;
  let announced = false;
  for (;;) {
    let runs = [];
    try {
      const { stdout } = await execFileAsync('gh', [
        'run', 'list', '--commit', sha, '--workflow', WORKFLOW_FILE, '--limit', '5',
        '--json', 'databaseId,status,conclusion,url,displayTitle',
      ], { cwd: root });
      runs = JSON.parse(stdout || '[]');
    } catch (error) {
      throw new Error(`gh run list упал: ${error.message}`);
    }
    if (runs.length > 0) {
      const run = runs[0];
      if (!announced) {
        announced = true;
        say(`workflow запущен: ${run.url} (${run.status})`);
      }
      if (run.status === 'completed') return run;
    }
    if (Date.now() >= deadline) return null;
    await sleep(pollMs);
  }
}

/** Инструкция при провале шага 6–8: changelog цел, тег цел, force-push запрещён. */
function failureInstructions({ tag, branch, run, reason }) {
  const lines = [
    '',
    `Workflow не принёс успеха: ${reason}.`,
    run ? `  запуск: ${run.url} (${run.conclusion})` : null,
    '',
    '  CHANGELOG не очищен — записи остаются в Unreleased.',
    `  Тег ${tag} не удалён: без явного решения тег не трогаем, force-push запрещён (AGENTS §14.4).`,
    '',
    '  Что делать:',
    run
      ? `  - посмотреть лог: gh run view ${run.databaseId} --log-failed`
      : `  - посмотреть запуски: gh run list --workflow ${WORKFLOW_FILE} --limit 3`,
    '  - починить, запушить и повторить запуск: gh run rerun <id> --failed,',
    '    либо выпустить следующую версию: npm run release / npm run release:patch.',
    '  - перевыпустить этот же тег (только с явного разрешения):',
    `      git tag -d ${tag} && git push origin :refs/tags/${tag}`,
    `    и повторить сценарий на ветке ${branch}.`,
  ];
  return lines.filter((line) => line !== null).join('\n');
}

/**
 * Полный сценарий релиза. opts: { kind, dryRun, noWait, branch, root,
 * waitTimeoutMs, pollMs, say } — root/timing/say переопределяются в тестах;
 * в проде приходят из CLI. Возвращает отчёт { ok, ... }; ok === false —
 * workflow не дал успеха (шаг 8), CLI по этому завершается единицей.
 */
export async function release(opts = {}) {
  const {
    kind,
    dryRun = false,
    noWait = false,
    branch = DEFAULT_BRANCH,
    root = ROOT,
    waitTimeoutMs = WAIT_TIMEOUT_MS,
    pollMs = WAIT_POLL_MS,
    say = (line) => process.stdout.write(`${line}\n`),
  } = opts;
  if (kind !== 'major' && kind !== 'patch') throw new Error('Нужен тип bump: --major или --patch');

  const { version: current } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const version = nextVersion(current, kind);
  const tag = `v${version}`;
  say(`Релиз v${current} → v${version} (${kind}${dryRun ? ', dry-run' : ''}${noWait ? ', без ожидания workflow' : ''})`);

  // --- Шаг 1: проверки (только чтение) ---
  const problems = [];
  const status = await git(['status', '--porcelain'], root);
  if (status) {
    problems.push(`рабочее дерево не чистое:\n${status.split('\n').map((line) => `    ${line}`).join('\n')}`);
  }
  const currentBranch = await git(['branch', '--show-current'], root);
  if (currentBranch !== branch) {
    problems.push(`ветка ${currentBranch || '(detached HEAD)'}, ожидается ${branch} (или явный --branch)`);
  }
  if (await git(['tag', '--list', tag], root)) problems.push(`тег ${tag} уже существует`);
  try {
    await git(['remote', 'get-url', 'origin'], root);
  } catch {
    problems.push('нет удалённого репозитория origin');
  }
  let ghOk = true;
  try {
    await execFileAsync('gh', ['--version'], { cwd: root });
  } catch {
    ghOk = false;
  }
  if (!ghOk) {
    if (dryRun) say('предупреждение: gh не найден — в боевом прогоне шаг ожидания workflow упадёт');
    else problems.push('gh не найден (нужен для ожидания workflow и gh release view)');
  }

  let notes = '';
  try {
    notes = extractUnreleased(await readFile(path.join(root, 'CHANGELOG.md'), 'utf8'));
  } catch (error) {
    problems.push(`CHANGELOG: ${error.message}`);
  }

  if (problems.length > 0) {
    say('\nПроверки не пройдены:');
    for (const problem of problems) say(`  ✗ ${problem}`);
    throw new Error(`проверки релиза не пройдены (${problems.length})`);
  }
  say('проверки: ok (дерево чистое, ветка, тег свободен, origin, gh, Unreleased непустой)');

  // --- Шаг 2: ворота ---
  for (const script of GATES) {
    say(`\n> npm run ${script}`);
    await runNpm(script, root);
  }
  say('ворота: ok');

  // --- Шаг 3: dry-run — план и выход ---
  if (dryRun) {
    say('\nПлан (ничего не записано, ничего не отправлено):');
    say(`  1. версия ${current} → ${version} (package.json + package-lock.json)`);
    say(`  2. заметка релиза: docs/releases/${tag}.md из Unreleased`);
    say(`  3. коммит «${COMMIT_RELEASE(tag)}»`);
    say(`  4. аннотированный тег ${tag}; push origin ${branch} и origin ${tag}`);
    say(`  5. ожидание workflow ${WORKFLOW_FILE} по sha тега; gh release view ${tag} (оба zip)`);
    say(`  6. сброс CHANGELOG; коммит «${COMMIT_RESET}»; push`);
    return { ok: true, dryRun: true, current, version, kind, branch };
  }

  // --- Шаг 4: версия, заметка, коммит ---
  const archive = await archiveRelease(version, notes, { root });
  say(`\nзаметка релиза: ${archive.file} (${archive.bytes} Б)`);
  await updatePackageVersion(version, { root });
  say(`версия: ${current} → ${version}`);

  await git(['add', '-A'], root);
  await git(['commit', '-m', COMMIT_RELEASE(tag)], root);
  say(`коммит: ${COMMIT_RELEASE(tag)} (${await git(['rev-parse', '--short', 'HEAD'], root)})`);

  // --- Шаг 5: тег и push ---
  await git(['tag', '-a', tag, '-m', `BroLoader ${tag}`], root);
  await git(['push', 'origin', branch], root);
  await git(['push', 'origin', tag], root);
  say(`тег ${tag}: создан и отправлен (origin/${branch}, ${tag})`);

  if (noWait) {
    say('\nБез ожидания workflow. Дальше вручную:');
    say(`  следите: gh run list --workflow ${WORKFLOW_FILE} --limit 3`);
    say(`  после успеха проверь: gh release view ${tag}`);
    say(`  сброс CHANGELOG после успеха: node tools/changelog.mjs reset,`);
    say(`    затем коммит «${COMMIT_RESET}» и push origin ${branch}.`);
    return { ok: true, noWait: true, current, version, tag, branch };
  }

  // --- Шаг 6: ожидание workflow и проверка релиза ---
  const tagSha = await git(['rev-list', '-n', '1', tag], root);
  say(`\nожидание workflow ${WORKFLOW_FILE} (sha тега ${tagSha}, до ${Math.round(waitTimeoutMs / 60_000)} мин)…`);
  let run = null;
  try {
    run = await waitForWorkflowRun({ root, sha: tagSha, timeoutMs: waitTimeoutMs, pollMs, say });
  } catch (error) {
    say(failureInstructions({ tag, branch, run: null, reason: error.message }));
    return { ok: false, version, tag, reason: error.message };
  }
  if (!run) {
    say(failureInstructions({ tag, branch, run: null, reason: `запуск не завершился за ${Math.round(waitTimeoutMs / 60_000)} мин` }));
    return { ok: false, version, tag, reason: 'timeout' };
  }
  if (run.conclusion !== 'success') {
    say(failureInstructions({ tag, branch, run, reason: `conclusion ${run.conclusion}` }));
    return { ok: false, version, tag, run, reason: run.conclusion };
  }

  let releaseInfo = null;
  try {
    const { stdout } = await execFileAsync('gh', ['release', 'view', tag, '--json', 'url,tagName,assets'], { cwd: root });
    releaseInfo = JSON.parse(stdout);
  } catch {
    releaseInfo = null;
  }
  if (!releaseInfo) {
    say(failureInstructions({ tag, branch, run, reason: `workflow успешен, но gh release view ${tag} ничего не нашёл` }));
    return { ok: false, version, tag, run, reason: 'no-release' };
  }
  const assetNames = (releaseInfo.assets ?? []).map((asset) => asset.name);
  const missingArchives = archiveNames(version).filter((name) => !assetNames.includes(name));
  if (missingArchives.length > 0) {
    say(failureInstructions({ tag, branch, run, reason: `на релизе нет архивов: ${missingArchives.join(', ')}` }));
    return { ok: false, version, tag, run, reason: 'missing-archives' };
  }

  // --- Шаг 7: сброс CHANGELOG, коммит, push ---
  const reset = await resetChangelog({ root });
  await git(['add', 'CHANGELOG.md'], root);
  await git(['commit', '-m', COMMIT_RESET], root);
  await git(['push', 'origin', branch], root);
  say(`\nРелиз ${tag} опубликован: ${releaseInfo.url}`);
  say(`Архивы: ${archiveNames(version).join(', ')}`);
  say(`CHANGELOG сброшен (${reset.bytes} Б); коммит «${COMMIT_RESET}» отправлен в origin/${branch}.`);
  return { ok: true, current, version, tag, url: releaseInfo.url, reset };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  let opts;
  try {
    opts = parseArgs(process.argv);
  } catch (error) {
    console.error(`[broloader] release: ${error.message}`);
    process.exit(2);
  }
  let report;
  try {
    report = await release(opts);
  } catch (error) {
    console.error('[broloader] release упал:', error.message);
    process.exit(1);
  }
  process.exit(report.ok === false ? 1 : 0);
}