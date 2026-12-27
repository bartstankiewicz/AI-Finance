import { useCallback, useState } from 'react'

// useState that survives unmounting (page switches) and refresh; per browser tab (sessionStorage) unless storage = localStorage
export default function usePersistentState(key, initialValue, storage = sessionStorage) {
  const [value, setValue] = useState(() => {
    const stored = storage.getItem(key)
    if (stored === null) return initialValue
    try {
      return JSON.parse(stored)
    } catch {
      storage.removeItem(key)
      return initialValue
    }
  })

  const setPersistentValue = useCallback(
    (next) => {
      setValue((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next
        storage.setItem(key, JSON.stringify(resolved))
        return resolved
      })
    },
    [key, storage],
  )

  return [value, setPersistentValue]
}
