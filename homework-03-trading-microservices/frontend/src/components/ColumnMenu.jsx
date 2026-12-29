import { useEffect, useRef } from 'react'
import { NO_SORT } from '../hooks/useTableView.js'

const MENU_WIDTH = 224 // px, keeps the menu inside the viewport near the right edge

// Header popover of DataTable: explicit sort direction + text filter of one column.
// Fixed position, so the table's scroll container does not clip it
export default function ColumnMenu({ col, anchor, sort, filter, onSortChange, onFilterChange, onClose }) {
  const ref = useRef(null)

  useEffect(() => {
    const doc = ref.current.ownerDocument
    const view = doc.defaultView
    const inside = (target) => ref.current?.contains(target) || anchor.contains(target)
    const onMouseDown = (e) => !inside(e.target) && onClose()
    const onKeyDown = (e) => e.key === 'Escape' && onClose()
    const onScroll = (e) => !ref.current?.contains(e.target) && onClose()
    doc.addEventListener('mousedown', onMouseDown)
    doc.addEventListener('keydown', onKeyDown)
    view.addEventListener('scroll', onScroll, true)
    view.addEventListener('resize', onClose)
    return () => {
      doc.removeEventListener('mousedown', onMouseDown)
      doc.removeEventListener('keydown', onKeyDown)
      view.removeEventListener('scroll', onScroll, true)
      view.removeEventListener('resize', onClose)
    }
  }, [anchor, onClose])

  const rect = anchor.getBoundingClientRect()
  const viewWidth = anchor.ownerDocument.defaultView.innerWidth
  const style = { top: rect.bottom + 4, left: Math.max(8, Math.min(rect.left, viewWidth - MENU_WIDTH - 8)), width: MENU_WIDTH }
  const [ascLabel, descLabel] = col.numeric ? ['Sort 1 → 9', 'Sort 9 → 1'] : ['Sort A → Z', 'Sort Z → A']
  const activeDir = sort?.key === col.key ? sort.dir : null

  const sortItem = (dir, label) => (
    <button
      className={activeDir === dir ? 'column-menu__item is-active' : 'column-menu__item'}
      aria-pressed={activeDir === dir}
      onClick={() => {
        onSortChange({ key: col.key, dir })
        onClose()
      }}
    >
      {label}
    </button>
  )

  return (
    <div ref={ref} className="column-menu" role="dialog" aria-label={`${col.label} column options`} style={style}>
      {col.sortable && onSortChange && (
        <div className="column-menu__group">
          {sortItem('asc', ascLabel)}
          {sortItem('desc', descLabel)}
          {activeDir && (
            <button
              className="column-menu__item"
              onClick={() => {
                onSortChange(NO_SORT)
                onClose()
              }}
            >
              Clear sort
            </button>
          )}
        </div>
      )}
      {col.filter && onFilterChange && (
        <div className="column-menu__group">
          <input
            className="input"
            type="search"
            autoFocus
            placeholder={`Filter ${String(col.label).toLowerCase()}...`}
            value={filter ?? ''}
            onChange={(e) => onFilterChange(col.key, e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && onClose()}
          />
          <button className="btn btn--link" disabled={!filter} onClick={() => onFilterChange(col.key, '')}>
            Clear filter
          </button>
        </div>
      )}
    </div>
  )
}
