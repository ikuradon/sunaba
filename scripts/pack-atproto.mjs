import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'

const app = JSON.parse(readFileSync('/tmp/sunaba-package.json', 'utf8'))
const packages = Object.keys(app.dependencies).filter(name => name.startsWith('@atproto'))
const roots = packages.map(name => `--filter-prod=${name}`)
const closure = packages.map(name => `--filter-prod=${name}...`)

function pnpm(...args) {
  execFileSync('pnpm', args, { stdio: 'inherit' })
}

pnpm('run', 'build:tooling')
pnpm('run', '--parallel', '--workspace-concurrency', 'Infinity', ...closure, 'prebuild')
const projects = JSON.parse(execFileSync(
  'pnpm', ['list', '--recursive', '--depth', '-1', '--json', ...roots], { encoding: 'utf8' },
))
if (projects.length !== packages.length || projects.some(project => app.dependencies[project.name] !== project.version)) {
  throw new Error('Pinned atproto source versions do not match the AppView manifest')
}

pnpm('exec', 'tsc', '--build', ...projects.map(project => `${project.path}/tsconfig.build.json`))
mkdirSync('/vendor')
pnpm('--recursive', ...closure, 'pack', '--pack-destination', '/vendor')
