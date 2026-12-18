import * as React from "react"
import { Slider } from "./slider"
import { cn } from "@actioneditor/ui/lib/utils"

export interface LabeledSliderProps {
  label: string
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  unit?: string
  className?: string
}

const LabeledSlider = React.forwardRef<HTMLDivElement, LabeledSliderProps>(
  ({ label, value, onChange, min = 0, max = 100, step = 1, unit = "", className }, ref) => {
    const displayValue = step < 1 ? value.toFixed(1) : Math.round(value).toString()
    const [editing, setEditing] = React.useState(false)
    const [editText, setEditText] = React.useState(displayValue)
    const inputRef = React.useRef<HTMLInputElement>(null)
    const valueButtonRef = React.useRef<HTMLButtonElement>(null)

    // Sync editText with external value when not editing
    React.useEffect(() => {
      if (!editing) {
        setEditText(displayValue)
      }
    }, [displayValue, editing])

    const commitEdit = () => {
      setEditing(false)
      const stripped = editText.replace(/[^0-9.\-]/g, "")
      const parsed = parseFloat(stripped)
      if (!isNaN(parsed)) {
        const clamped = Math.max(min, Math.min(max, parsed))
        onChange(clamped)
      }
    }

    const handleKeyDown = (e: React.KeyboardEvent) => {
      if (e.key === "Enter") {
        commitEdit()
      } else if (e.key === "Escape") {
        setEditing(false)
        setEditText(displayValue)
      } else {
        return
      }
      // Keyboard edits hand focus back to the value button the input replaced
      requestAnimationFrame(() => valueButtonRef.current?.focus())
    }

    return (
      <div ref={ref} className={cn("space-y-1", className)}>
        <div className="flex items-center justify-between">
          <span className="text-10px text-text-secondary">{label}</span>
          {editing ? (
            <input
              ref={inputRef}
              type="text"
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              onBlur={commitEdit}
              onKeyDown={handleKeyDown}
              autoFocus
              aria-label={label}
              className="text-10px font-mono text-text-primary bg-background-tertiary px-1.5 py-0.5 rounded border border-primary w-16 text-right outline-none"
            />
          ) : (
            <button
              ref={valueButtonRef}
              type="button"
              aria-label={`${label} ${displayValue}${unit}`}
              className="text-10px font-mono text-text-primary bg-background-tertiary px-1.5 py-0.5 rounded border border-border cursor-text hover:border-text-muted transition-colors"
              onClick={() => {
                setEditText(displayValue)
                setEditing(true)
              }}
            >
              {displayValue}
              {unit}
            </button>
          )}
        </div>
        <Slider
          value={[value]}
          onValueChange={(values) => onChange(values[0])}
          min={min}
          max={max}
          step={step}
          className="h-1.5"
        />
      </div>
    )
  }
)
LabeledSlider.displayName = "LabeledSlider"

export interface InspectorSliderProps {
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  className?: string
}

const InspectorSlider = React.forwardRef<HTMLDivElement, InspectorSliderProps>(
  ({ value, onChange, min = 0, max = 100, step = 1, className }, ref) => {
    return (
      <div ref={ref} className={cn("flex items-center gap-3", className)}>
        <Slider
          value={[value]}
          onValueChange={(values) => onChange(values[0])}
          min={min}
          max={max}
          step={step}
          className="flex-1 h-1.5"
        />
        <span className="text-10px font-mono text-text-primary w-8 text-right bg-background-tertiary px-1 py-0.5 rounded border border-border">
          {Math.round(value)}
        </span>
      </div>
    )
  }
)
InspectorSlider.displayName = "InspectorSlider"

export { LabeledSlider, InspectorSlider }
