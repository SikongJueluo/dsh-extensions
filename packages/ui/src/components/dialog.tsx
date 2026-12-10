import * as React from 'react'
import { Dialog as BaseDialog } from '@base-ui/react/dialog'
import { ArrowLeft, X } from 'lucide-react'
import { cn } from '../lib/cn'
import { useTopLayer } from '../lib/top-layer'

export interface DialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: React.ReactNode
  description?: React.ReactNode
  children?: React.ReactNode
  footer?: React.ReactNode
  headerActions?: React.ReactNode
  closeLabel?: string
  onBack?: () => void
  backLabel?: string
  className?: string
}

/**
 * Modal dialog on Base UI. Focus trapping, Escape, and focus return are Base UI's contract; the
 * portal stays inside the slot subtree for the host theme, and joins the top layer while open.
 * `onBack` swaps the dismiss button for a header back control; `headerActions` renders beside it.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  headerActions,
  closeLabel = 'Close',
  onBack,
  backLabel = 'Back',
  className,
}: DialogProps) {
  const [container, setContainer] = React.useState<HTMLDivElement | null>(null)
  const containerRef = React.useRef<HTMLDivElement | null>(null)
  useTopLayer(containerRef, open && container !== null)

  return (
    <div
      ref={(element) => {
        containerRef.current = element
        setContainer(element)
      }}
    >
      <BaseDialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
        {container ? (
          <BaseDialog.Portal container={container}>
            <BaseDialog.Backdrop
              className={cn(
                'dshx:pointer-events-auto dshx:fixed dshx:inset-0 dshx:z-[60] dshx:bg-black/45',
                'dshx:transition-opacity dshx:duration-150',
                'dshx:data-[starting-style]:opacity-0 dshx:data-[ending-style]:opacity-0',
              )}
            />
            <BaseDialog.Popup
              className={cn(
                'dshx:pointer-events-auto dshx:fixed dshx:left-1/2 dshx:top-1/2 dshx:z-[61] dshx:flex dshx:max-h-[86vh] dshx:w-[min(640px,94vw)]',
                'dshx:-translate-x-1/2 dshx:-translate-y-1/2 dshx:flex-col dshx:overflow-hidden',
                'dshx:rounded-card dshx:border dshx:border-border-strong dshx:bg-surface dshx:text-fg',
                'dshx:shadow-2xl dshx:outline-none',
                'dshx:transition-[opacity,scale] dshx:duration-150',
                'dshx:data-[starting-style]:scale-95 dshx:data-[starting-style]:opacity-0',
                'dshx:data-[ending-style]:scale-95 dshx:data-[ending-style]:opacity-0',
                className,
              )}
            >
              <div className="dshx:flex dshx:items-start dshx:justify-between dshx:gap-3 dshx:border-b dshx:border-border dshx:px-5 dshx:py-3.5">
                {onBack ? (
                  <button
                    type="button"
                    aria-label={backLabel}
                    onClick={onBack}
                    className={cn(
                      'dshx:-ml-2 dshx:inline-flex dshx:min-h-8 dshx:shrink-0 dshx:cursor-pointer dshx:items-center dshx:gap-1',
                      'dshx:rounded-control dshx:px-1.5 dshx:text-sm dshx:text-fg-muted',
                      'dshx:hover:bg-surface-2 dshx:hover:text-fg dshx:pointer-coarse:min-h-11',
                    )}
                  >
                    <ArrowLeft className="dshx:size-4" aria-hidden />
                    <span>{backLabel}</span>
                  </button>
                ) : null}
                <div className="dshx:flex dshx:min-w-0 dshx:flex-1 dshx:flex-col dshx:gap-0.5">
                  <BaseDialog.Title className="dshx:text-base dshx:font-semibold dshx:text-fg">
                    {title}
                  </BaseDialog.Title>
                  {description ? (
                    <BaseDialog.Description className="dshx:text-2xs dshx:text-fg-muted">
                      {description}
                    </BaseDialog.Description>
                  ) : null}
                </div>
                {headerActions === undefined ? null : (
                  <div className="dshx:flex dshx:shrink-0 dshx:items-center">{headerActions}</div>
                )}
                {onBack ? null : (
                  <BaseDialog.Close
                    aria-label={closeLabel}
                    className={cn(
                      'dshx:-mr-1.5 dshx:inline-flex dshx:size-8 dshx:shrink-0 dshx:items-center dshx:justify-center',
                      'dshx:rounded-control dshx:text-fg-muted dshx:hover:bg-surface-2 dshx:hover:text-fg',
                      'dshx:pointer-coarse:size-11',
                    )}
                  >
                    <X className="dshx:size-4" />
                  </BaseDialog.Close>
                )}
              </div>
              {children ? (
                <div className="dshx:min-h-0 dshx:flex-1 dshx:overflow-y-auto dshx:px-5 dshx:py-4">
                  {children}
                </div>
              ) : null}
              {footer ? (
                <div className="dshx:flex dshx:flex-wrap dshx:items-center dshx:justify-end dshx:gap-2 dshx:border-t dshx:border-border dshx:px-5 dshx:py-3">
                  {footer}
                </div>
              ) : null}
            </BaseDialog.Popup>
          </BaseDialog.Portal>
        ) : null}
      </BaseDialog.Root>
    </div>
  )
}
