import { useTranslations } from "use-intl";
import React, { useCallback, useState, useEffect, useRef } from "react";

interface ScreenPoint {
  x: number;
  y: number;
  time: number;
  screenX: number;
  screenY: number;
  controlPoints?: {
    cp1: { x: number; y: number };
    cp2: { x: number; y: number };
  };
}

interface MotionPathHandlesProps {
  points: ScreenPoint[];
  canvasWidth: number;
  canvasHeight: number;
  selectedPoint: number | null;
  hoveredPoint: number | null;
  disabled: boolean;
  onPointSelect: (index: number) => void;
  onPointHover: (index: number | null) => void;
  onPointMove: (index: number, screenX: number, screenY: number) => void;
  onPointRemove: (index: number) => void;
  onControlPointMove: (
    pointIndex: number,
    handleType: "cp1" | "cp2",
    screenX: number,
    screenY: number
  ) => void;
}

interface DragState {
  type: "point" | "cp1" | "cp2";
  pointIndex: number;
  startX: number;
  startY: number;
  initialX: number;
  initialY: number;
}

export const MotionPathHandles: React.FC<MotionPathHandlesProps> = ({
  points,
  canvasWidth: _canvasWidth,
  canvasHeight: _canvasHeight,
  selectedPoint,
  hoveredPoint,
  disabled,
  onPointSelect,
  onPointHover,
  onPointMove,
  onPointRemove,
  onControlPointMove,
}) => {
  const t = useTranslations("editorDialogs.motionPathHandles");
  void _canvasWidth;
  void _canvasHeight;
  const [dragState, setDragState] = useState<DragState | null>(null);
  const svgRef = useRef<SVGGElement>(null);
  // The pointer dragging a point, and whether a finger or pen is pressing one
  // (a long press then sends contextmenu, which must not remove the point).
  const dragPointerRef = useRef<number | null>(null);
  const touchPressRef = useRef(false);
  // Right-click removes a point, which a finger does not have. A point picked
  // by a finger or pen shows a remove button beside it instead.
  const [touchPicked, setTouchPicked] = useState(false);

  // Points and control points followed mouse events only, so a finger could
  // not move one. A press with the main button (a finger or a pen counts) by
  // the first pointer drags now; a second finger is ignored, and a press the
  // browser takes away ends the drag as a release does.
  const handlePointerDown = useCallback(
    (
      e: React.PointerEvent,
      type: "point" | "cp1" | "cp2",
      pointIndex: number,
      initialX: number,
      initialY: number
    ) => {
      if (disabled) return;
      if (e.button !== 0 || !e.isPrimary) return;
      e.stopPropagation();
      dragPointerRef.current = e.pointerId;
      touchPressRef.current = e.pointerType !== "mouse";

      setDragState({
        type,
        pointIndex,
        startX: e.clientX,
        startY: e.clientY,
        initialX,
        initialY,
      });

      if (type === "point") {
        onPointSelect(pointIndex);
        setTouchPicked(e.pointerType !== "mouse");
      }
    },
    [disabled, onPointSelect]
  );

  // The press's mouse event, as before: no text selection, and no further.
  const stopMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
    },
    [disabled]
  );

  const handlePointerMove = useCallback(
    (e: PointerEvent) => {
      if (!dragState || e.pointerId !== dragPointerRef.current) return;

      const deltaX = e.clientX - dragState.startX;
      const deltaY = e.clientY - dragState.startY;
      const newX = dragState.initialX + deltaX;
      const newY = dragState.initialY + deltaY;

      if (dragState.type === "point") {
        onPointMove(dragState.pointIndex, newX, newY);
      } else {
        onControlPointMove(dragState.pointIndex, dragState.type, newX, newY);
      }
    },
    [dragState, onPointMove, onControlPointMove]
  );

  const handlePointerUp = useCallback((e: PointerEvent) => {
    if (e.pointerId !== dragPointerRef.current) return;
    dragPointerRef.current = null;
    touchPressRef.current = false;
    setDragState(null);
  }, []);

  useEffect(() => {
    if (dragState) {
      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerUp);
      return () => {
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerUp);
      };
    }
  }, [dragState, handlePointerMove, handlePointerUp]);

  // Right-click removes a point. A long press by a finger or pen also sends
  // contextmenu, while the point is held to be dragged: that removed the point
  // under the finger, so it only stops the browser's own menu.
  const handleContextMenu = useCallback(
    (e: React.MouseEvent, index: number) => {
      e.preventDefault();
      const pointerType = (e.nativeEvent as Partial<PointerEvent>).pointerType;
      if (touchPressRef.current || pointerType === "touch" || pointerType === "pen") {
        return;
      }
      if (points.length > 2) {
        onPointRemove(index);
      }
    },
    [points.length, onPointRemove]
  );

  // Hover is a mouse's: a finger's press would leave the point lit.
  const hoverPoint = (e: React.PointerEvent, index: number | null) => {
    if (e.pointerType === "mouse") onPointHover(index);
  };

  return (
    <g ref={svgRef}>
      {points.map((point, index) => {
        const isSelected = selectedPoint === index;
        const isHovered = hoveredPoint === index;
        const showHandles = isSelected && point.controlPoints;

        return (
          <g key={`point-${index}`}>
            {showHandles && point.controlPoints && (
              <>
                <line
                  x1={point.controlPoints.cp1.x}
                  y1={point.controlPoints.cp1.y}
                  x2={point.screenX}
                  y2={point.screenY}
                  stroke="var(--purple-9)"
                  strokeWidth="1"
                  opacity="0.6"
                />
                <line
                  x1={point.screenX}
                  y1={point.screenY}
                  x2={point.controlPoints.cp2.x}
                  y2={point.controlPoints.cp2.y}
                  stroke="var(--purple-9)"
                  strokeWidth="1"
                  opacity="0.6"
                />

                {(["cp1", "cp2"] as const).map((cp) => {
                  const handle = point.controlPoints![cp];
                  return (
                    // biome-ignore lint/a11y/noStaticElementInteractions: pointer drag of a bezier control handle on the preview canvas (Edit on canvas mode); the keyboard edits the path from the inspector's Motion Path section (path type, Add point, Clear path)
                    <g
                      key={cp}
                      className="cursor-move pointer-events-auto"
                      onPointerDown={(e) =>
                        handlePointerDown(e, cp, index, handle.x, handle.y)
                      }
                      onMouseDown={stopMouseDown}
                    >
                      {/* A finger-sized target around the 5px dot. */}
                      <circle
                        cx={handle.x}
                        cy={handle.y}
                        r="12"
                        fill="transparent"
                        className="hidden pointer-coarse:inline"
                      />
                      <circle
                        cx={handle.x}
                        cy={handle.y}
                        r="5"
                        fill="var(--purple-9)"
                        stroke="white"
                        strokeWidth="1"
                      />
                    </g>
                  );
                })}
              </>
            )}

            {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer drag, hover and right-click on a path point on the preview canvas (Edit on canvas mode); the keyboard edits the path from the inspector's Motion Path section (Add point, Clear path) */}
            <g
              transform={`translate(${point.screenX}, ${point.screenY}) rotate(45)`}
              className="pointer-events-auto cursor-move"
              onPointerDown={(e) =>
                handlePointerDown(e, "point", index, point.screenX, point.screenY)
              }
              onMouseDown={stopMouseDown}
              onPointerEnter={(e) => hoverPoint(e, index)}
              onPointerLeave={(e) => hoverPoint(e, null)}
              onContextMenu={(e) => handleContextMenu(e, index)}
            >
              {/* A finger-sized target around the 14px diamond. */}
              <circle r="16" fill="transparent" className="hidden pointer-coarse:inline" />
              <rect
                x="-7"
                y="-7"
                width="14"
                height="14"
                fill={isSelected ? "var(--cyan-9)" : isHovered ? "var(--cyan-8)" : "white"}
                stroke={isSelected ? "white" : "var(--cyan-9)"}
                strokeWidth="2"
                rx="2"
              />

              {index === 0 && (
                <text
                  transform="rotate(-45)"
                  x="0"
                  y="4"
                  textAnchor="middle"
                  fill={isSelected ? "white" : "var(--cyan-9)"}
                  fontSize="8"
                  fontWeight="bold"
                  className="pointer-events-none select-none"
                >
                  S
                </text>
              )}
              {index === points.length - 1 && index !== 0 && (
                <text
                  transform="rotate(-45)"
                  x="0"
                  y="4"
                  textAnchor="middle"
                  fill={isSelected ? "white" : "var(--cyan-9)"}
                  fontSize="8"
                  fontWeight="bold"
                  className="pointer-events-none select-none"
                >
                  E
                </text>
              )}
            </g>

            {isSelected && touchPicked && !disabled && !dragState && points.length > 2 && (
              <g
                transform={`translate(${point.screenX + 26}, ${point.screenY - 26})`}
                className="pointer-events-auto cursor-pointer"
                role="button"
                aria-label={t("removePoint")}
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={stopMouseDown}
                onClick={(e) => {
                  e.stopPropagation();
                  setTouchPicked(false);
                  onPointRemove(index);
                }}
              >
                <circle r="16" fill="transparent" />
                <circle r="11" fill="var(--red-9)" stroke="white" strokeWidth="1.5" />
                <path d="M-4 -4 L4 4 M4 -4 L-4 4" stroke="white" strokeWidth="2" strokeLinecap="round" />
              </g>
            )}
          </g>
        );
      })}
    </g>
  );
};

export default MotionPathHandles;
