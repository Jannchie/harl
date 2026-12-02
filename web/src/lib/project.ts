// 会话 → 项目。在 git 仓库里的按仓库归（同一个仓库的各个 clone、worktree 是一个项目，后端认，见 crates/harl/src/repo.rs），
// 不在的按工作目录。后端从日志开头取 cwd；取不到就退回按 provider 的存放位置猜。
import { t } from '../i18n'

export interface Project {
  /** 分组键：仓库是 `git:` 加地址，目录是路径；都小写、`/` 分隔、去掉结尾斜杠（和后端 summary::project_key 一致） */
  key: string
  /** 仓库名或目录名 */
  label: string
  /** 仓库地址或完整路径，悬停时显示 */
  path: string
}

function repoProject(repo: string): Project {
  return { key: `git:${repo}`.toLowerCase(), label: repo.split('/').pop() || repo, path: repo }
}

export function projectOf(s: { cwd?: string | null; repo?: string | null }): Project {
  if (s.repo) return repoProject(s.repo)
  const cwd = s.cwd?.replace(/\\/g, '/').replace(/\/+$/, '')
  // label 每次现取：切换语言后跟着变
  if (!cwd) return { key: '', label: t('common.project.unknown'), path: '' }
  const label = cwd.split('/').filter(Boolean).pop() ?? cwd
  return { key: cwd.toLowerCase(), label, path: cwd }
}

/** 汇总接口给的项目选项：`git:` 开头的是仓库，其余是工作目录 */
export function projectOfOption(v: string): Project {
  return v.startsWith('git:') ? repoProject(v.slice(4)) : projectOf({ cwd: v })
}
