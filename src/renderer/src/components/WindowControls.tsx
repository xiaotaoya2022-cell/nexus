// 自绘窗口控制钮（复用自 MEMORA 统一三键规范 + 轻量模式悬浮气泡）：
// 最小化（收起至任务栏）/ 最大化或还原（全屏展开视图）/ 轻量模式（收起主窗至托盘，闲置自动释放界面内存）。

import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import { nexus } from '../lib/api'
import { t, useLang } from '../i18n'

function MinIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 14 14" aria-hidden>
      <line x1="2.8" y1="7" x2="11.2" y2="7" strokeWidth="1.65" />
    </svg>
  )
}

function MaxIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 14 14" aria-hidden>
      <rect x="2.7" y="2.7" width="8.6" height="8.6" rx="1.6" strokeWidth="1.55" />
    </svg>
  )
}

function RestoreIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 14 14" aria-hidden>
      <path
        d="M4.6 3.5V2.9a1.3 1.3 0 0 1 1.3-1.3h5.2a1.3 1.3 0 0 1 1.3 1.3v5.2a1.3 1.3 0 0 1-1.3 1.3h-.6"
        strokeWidth="1.45"
      />
      <rect x="2.1" y="4.5" width="7.4" height="7.4" rx="1.4" strokeWidth="1.55" />
    </svg>
  )
}

function LiteModeIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 14 14" aria-hidden>
      <path d="M8.8 2.2H4.2a2 2 0 0 0-2 2v5.6a2 2 0 0 0 2 2h4.6" strokeOpacity="0.48" />
      <line x1="11.8" y1="2.2" x2="11.8" y2="11.8" strokeWidth="2.1" />
      <path d="M4.8 7h4.3M7.2 4.9L9.4 7 7.2 9.1" />
    </svg>
  )
}

export function WindowControls(): JSX.Element {
  useLang() // 语言切换时重渲染
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    void nexus.isMaximized().then(setMaximized)
    return nexus.onMaximizeChange(setMaximized)
  }, [])

  const maxTitle = maximized ? t('win.restore.tipTitle') : t('win.max.tipTitle')
  const maxSub = maximized ? t('win.restore.tipSub') : t('win.max.tipSub')

  return (
    <div className="nx-win-controls" data-no-drag="">
      <div className="nx-win-lite-wrap">
        <button
          type="button"
          id="btn-win-min"
          aria-label={t('win.min.tipTitle')}
          onClick={() => void nexus.minimizeWindow()}
          className="nx-win-ctrl-btn nx-win-ctrl-min"
        >
          <MinIcon />
        </button>
        <div className="nx-win-lite-tip" role="tooltip">
          <div className="nx-win-lite-tip-title">
            <span className="nx-win-lite-tip-dot dot-sky" />
            <span>{t('win.min.tipTitle')}</span>
          </div>
          <div className="nx-win-lite-tip-sub">{t('win.min.tipSub')}</div>
        </div>
      </div>

      <div className="nx-win-lite-wrap">
        <button
          type="button"
          id="btn-win-max"
          aria-label={maxTitle}
          onClick={() => void nexus.toggleMaximizeWindow()}
          className="nx-win-ctrl-btn nx-win-ctrl-max"
        >
          {maximized ? <RestoreIcon /> : <MaxIcon />}
        </button>
        <div className="nx-win-lite-tip" role="tooltip">
          <div className="nx-win-lite-tip-title">
            <span className="nx-win-lite-tip-dot dot-indigo" />
            <span>{maxTitle}</span>
          </div>
          <div className="nx-win-lite-tip-sub">{maxSub}</div>
        </div>
      </div>

      <div className="nx-win-lite-wrap">
        <button
          type="button"
          id="btn-win-close"
          aria-label={t('win.lite.tipTitle')}
          onClick={() => void nexus.closeWindow()}
          className="nx-win-ctrl-btn nx-win-ctrl-lite"
        >
          <LiteModeIcon />
        </button>
        <div className="nx-win-lite-tip" role="tooltip">
          <div className="nx-win-lite-tip-title">
            <span className="nx-win-lite-tip-dot" />
            <span>{t('win.lite.tipTitle')}</span>
          </div>
          <div className="nx-win-lite-tip-sub">{t('win.lite.tipSub')}</div>
        </div>
      </div>
    </div>
  )
}
