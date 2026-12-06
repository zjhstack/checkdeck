import type { ReactNode } from 'react';

/**
 * 应用内弹窗。
 *
 * 为什么不用 window.prompt / window.confirm：
 *  - 原生弹窗在 WebView2 里是个系统级的白框，和深色界面完全割裂；
 *  - prompt 只能填一个字符串，所以"改打卡项"要弹两次（先改名、再手打
 *    `daily/weekly/monthly/none`）—— 让用户背英文枚举值是不可接受的；
 *  - 原生 confirm 不能显示格式化说明，长文案会被压成一行。
 * 所以这里自己做一套，字段由调用方给，样式复用 .modal 系列。
 */
interface Props {
  title: string;
  /** 标题下的一句说明，比如"这会连它下面的角色一起删掉" */
  desc?: ReactNode;
  children?: ReactNode;
  okText?: string;
  cancelText?: string;
  /** 危险操作：确定按钮变红，防止手滑 */
  danger?: boolean;
  busy?: boolean;
  okDisabled?: boolean;
  onCancel: () => void;
  onOk: () => void;
}

export function Modal({
  title,
  desc,
  children,
  okText = '保存',
  cancelText = '取消',
  danger,
  busy,
  okDisabled,
  onCancel,
  onOk,
}: Props) {
  return (
    <div className="modal-mask" onClick={onCancel}>
      <div
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel();
        }}
      >
        <h3>{title}</h3>
        {desc && (
          <p className="muted" style={{ marginTop: -8, marginBottom: 12 }}>
            {desc}
          </p>
        )}
        {children}
        <div className="modal-ops">
          <button className="ghost" onClick={onCancel}>
            {cancelText}
          </button>
          <button
            className={`primary${danger ? ' danger-btn' : ''}`}
            disabled={busy || okDisabled}
            onClick={onOk}
          >
            {busy ? '处理中…' : okText}
          </button>
        </div>
      </div>
    </div>
  );
}
