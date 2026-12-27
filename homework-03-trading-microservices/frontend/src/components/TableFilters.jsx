// DataTable emptyMessage when rows exist but none pass the filters
export function NoMatches({ onClear }) {
  return (
    <>
      No rows match the current filters.{' '}
      <button className="btn btn--link" onClick={onClear}>Clear filters</button>
    </>
  )
}
