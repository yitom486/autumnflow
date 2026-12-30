"use client";
// beui.dev/components/agents/todo-list

import { ChevronDown, ListTodo } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { type ReactNode, useId, useLayoutEffect, useRef } from "react";
import { ClipResizeFrame } from "@/components/agents/clip-resize-frame";
import { ActionSwapRollText } from "@/components/motion/action-swap-roll";
import {
  EASE_OUT,
  SPRING_LAYOUT,
  SPRING_SWAP,
} from "@/lib/ease";
import { useStatusOpen } from "@/lib/hooks/use-status-open";
import { formatNumber, useLocale, useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export type TodoItemStatus =
  | "pending"
  | "in-progress"
  | "paused"
  | "completed"
  | "cancelled";

export interface TodoItem {
  /** Unique key for the row. */
  id: string;
  /** Task text; struck through when completed. */
  title: ReactNode;
  /** Task state; sets the icon and text tone. Default: "pending" */
  status?: TodoItemStatus;
  /** Ring fill from 0 to 100 while in progress; unset spins a partial ring. */
  progress?: number;
  /** Muted text at the end of the row, such as a time or count. */
  detail?: ReactNode;
}

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const todoListMessages = {
  title: "To-dos",
  label: "Agent task list",
  progress: "{completed} of {total} tasks completed",
  empty: "No tasks yet",
  pending: "Pending",
  inProgress: "In progress",
  paused: "Paused",
  completed: "Completed",
  cancelled: "Cancelled",
};

export type TodoListMessages = typeof todoListMessages;

const STATUS_MESSAGE = {
  pending: "pending",
  "in-progress": "inProgress",
  paused: "paused",
  completed: "completed",
  cancelled: "cancelled",
} as const satisfies Record<TodoItemStatus, keyof TodoListMessages>;

export interface TodoListProps {
  /** The tasks, each with a status. */
  items: TodoItem[];
  /** Header text. Default: "To-dos" */
  title?: ReactNode;
  /** Whether the backing turn is actively running. When false, in-progress rows render statically as paused instead of spinning. Default: true */
  active?: boolean;
  /** Whether the list is expanded, for controlled use. */
  open?: boolean;
  /** Whether the list starts expanded when uncontrolled. Default: true */
  defaultOpen?: boolean;
  /** Called with the new state when the list expands or collapses. */
  onOpenChange?: (open: boolean) => void;
  /** Collapses the list once every task is completed. Default: true */
  collapseOnComplete?: boolean;
  /** Height in px before the task list scrolls. Default: 248 */
  maxHeight?: number;
  /** Override any built-in string. `{completed}` and `{total}` fill `progress`. */
  labels?: Partial<TodoListMessages>;
  /** Classes merged onto the root element. */
  className?: string;
}

function TodoHeaderIcon({ complete }: { complete: boolean }) {
  const reduce = useReducedMotion() ?? false;

  return (
    <span
      aria-hidden="true"
      className="relative grid size-6 shrink-0 place-items-center"
    >
      <AnimatePresence initial={false} mode="popLayout">
        {complete ? (
          <motion.svg
            key="complete"
            viewBox="0 0 24 24"
            initial={reduce ? { opacity: 1 } : { opacity: 0, scale: 0.72 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={reduce ? { duration: 0 } : SPRING_SWAP}
            className="absolute size-5.5 overflow-visible text-success"
          >
            <circle cx="12" cy="12" r="9" fill="currentColor" />
            <motion.path
              d="M7.5 12.25 10.5 15.25 16.75 8.75"
              fill="none"
              stroke="white"
              strokeWidth="2.25"
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={reduce ? { pathLength: 1 } : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={
                reduce ? { duration: 0 } : { duration: 0.24, ease: EASE_OUT }
              }
            />
          </motion.svg>
        ) : (
          <motion.span
            key="todo"
            initial={reduce ? { opacity: 1 } : { opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.72 }}
            transition={reduce ? { duration: 0 } : SPRING_SWAP}
            className="absolute grid place-items-center text-muted-foreground"
          >
            <ListTodo className="size-4" />
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

function TodoStatusIcon({
  status,
  progress,
}: {
  status: TodoItemStatus;
  progress?: number;
}) {
  const reduce = useReducedMotion() ?? false;
  const normalizedProgress =
    progress === undefined ? 0.68 : Math.min(100, Math.max(0, progress)) / 100;

  const isIndeterminate = status === "in-progress" && progress === undefined;

  return (
    <motion.svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      initial={false}
      className={cn(
        "mx-0.5 size-5 shrink-0 overflow-visible text-muted-foreground",
        status === "in-progress" && "text-signal",
        status === "paused" && "text-warning",
        status === "completed" && "text-success",
        status === "cancelled" && "text-destructive",
      )}
    >
      <motion.circle
        cx="12"
        cy="12"
        r="9"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeDasharray={status === "pending" ? "2 3" : undefined}
        strokeLinecap="round"
        initial={false}
        animate={{ fillOpacity: status === "completed" || status === "paused" ? 0.08 : 0 }}
        transition={reduce ? { duration: 0 } : { duration: 0.18, ease: EASE_OUT }}
        className={cn(
          status === "in-progress" && "opacity-25",
          status === "paused" && "opacity-60",
        )}
      />
      {isIndeterminate ? (
        <g
          data-slot="todo-status-spinner"
          className={cn(!reduce && "animate-spin [animation-duration:1.05s] motion-reduce:animate-none")}
          style={{ transformOrigin: "12px 12px" }}
        >
          <circle
            cx="12"
            cy="12"
            r="9"
            pathLength="1"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray="0.34 0.66"
          />
        </g>
      ) : (
        <motion.circle
          cx="12"
          cy="12"
          r="9"
          pathLength="1"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          initial={false}
          animate={{
            pathLength: status === "in-progress" ? normalizedProgress : 0,
            opacity: status === "in-progress" ? 1 : 0,
            rotate: -90,
          }}
          transition={reduce ? { duration: 0 } : SPRING_LAYOUT}
          style={{ transformOrigin: "12px 12px" }}
        />
      )}
      <motion.path
        d="M7.5 12.25 10.5 15.25 16.75 8.75"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        initial={false}
        animate={{
          pathLength: status === "completed" ? 1 : 0,
          opacity: status === "completed" ? 1 : 0,
        }}
        transition={reduce ? { duration: 0 } : { duration: 0.24, ease: EASE_OUT }}
      />
      <motion.path
        d="M9.75 8.75v6.5M14.25 8.75v6.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        initial={false}
        animate={{
          pathLength: status === "paused" ? 1 : 0,
          opacity: status === "paused" ? 1 : 0,
        }}
        transition={reduce ? { duration: 0 } : { duration: 0.2, ease: EASE_OUT }}
      />
      <motion.path
        d="M8.5 8.5 15.5 15.5M15.5 8.5 8.5 15.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        initial={false}
        animate={{
          pathLength: status === "cancelled" ? 1 : 0,
          opacity: status === "cancelled" ? 1 : 0,
        }}
        transition={reduce ? { duration: 0 } : { duration: 0.2, ease: EASE_OUT }}
      />
    </motion.svg>
  );
}

export function TodoList({
  items,
  title,
  active = true,
  open,
  defaultOpen = true,
  onOpenChange,
  collapseOnComplete = true,
  maxHeight = 248,
  labels,
  className,
}: TodoListProps) {
  const reduce = useReducedMotion() ?? false;
  const t = useMessages("todoList", todoListMessages, labels);
  const { locale } = useLocale();
  const baseId = useId();
  const triggerId = `${baseId}-trigger`;
  const contentId = `${baseId}-content`;
  const viewportRef = useRef<HTMLDivElement>(null);
  const completed = items.filter((item) => item.status === "completed").length;
  const allComplete = items.length > 0 && completed === items.length;
  const itemCount = items.length;
  // Reopens when finished work gets a new item; folds once everything is
  // done AND collapseOnComplete is enabled (including when a running turn
  // finishes after already reaching 100%, or when mounting already complete).
  const shouldCollapse = allComplete && collapseOnComplete;
  const [currentOpen, setOpen] = useStatusOpen({
    status: shouldCollapse,
    initialStatus: false,
    open,
    defaultOpen,
    onOpenChange,
    decide: (wasCollapsed, isCollapsed) => {
      if (wasCollapsed && !isCollapsed) return true;
      if (!wasCollapsed && isCollapsed) return false;
      return undefined;
    },
  });

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || itemCount === 0) return;

    const frame = requestAnimationFrame(() => {
      if (viewport.scrollHeight <= viewport.clientHeight) return;
      if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({
          top: viewport.scrollHeight,
          behavior: reduce ? "auto" : "smooth",
        });
      } else {
        viewport.scrollTop = viewport.scrollHeight;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [itemCount, reduce]);

  return (
    // The card's bottom edge glides as the list folds or opens, instead of
    // the old fold that snapped the edge up once it finished.
    <ClipResizeFrame
      role="region"
      aria-label={t("label")}
      className={cn("w-full", className)}
    >
      <button
        id={triggerId}
        type="button"
        aria-expanded={currentOpen}
        aria-controls={contentId}
        onClick={() => setOpen(!currentOpen)}
        className="group flex h-11 w-full items-center gap-2.5 rounded-2xl px-3.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <TodoHeaderIcon complete={allComplete} />
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground/90">
          {title ?? t("title")}
        </h3>
        <span
          className={cn(
            "shrink-0 text-xs font-medium tabular-nums text-muted-foreground",
            allComplete && "text-success",
          )}
        >
          <span className="sr-only">
            {t("progress", { completed, total: items.length })}
          </span>
          <span aria-hidden="true" className="inline-flex">
            <ActionSwapRollText value={String(completed)}>
              {formatNumber(completed, locale)}
            </ActionSwapRollText>
            <span>/</span>
            <span>{formatNumber(items.length, locale)}</span>
          </span>
        </span>
        <motion.span
          aria-hidden="true"
          animate={{ rotate: currentOpen ? 180 : 0 }}
          transition={reduce ? { duration: 0 } : SPRING_SWAP}
          className="text-muted-foreground/50 transition-colors group-hover:text-muted-foreground"
        >
          <ChevronDown className="size-3.5" />
        </motion.span>
      </button>

      {/* The list leaves the layout at once when folding (popLayout) and
          fades under the rising edge; opening, it fades in as the edge drops. */}
      <AnimatePresence initial={false} mode="popLayout">
      {currentOpen ? (
      <motion.div
        key="list"
        id={contentId}
        role="region"
        aria-labelledby={triggerId}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1, transition: { duration: 0.2, ease: EASE_OUT } }}
        exit={{ opacity: 0, transition: { duration: 0.14, ease: EASE_OUT } }}
        className="w-full"
      >
        <div
          ref={viewportRef}
          className="scrollbar-hide overflow-y-auto px-2 pb-2"
          style={{ maxHeight }}
        >
          {items.length ? (
            <ol aria-live="polite" className="space-y-0">
            <AnimatePresence initial={false} mode="popLayout">
              {items.map((item) => {
                const rawStatus = item.status ?? "pending";
                const status: TodoItemStatus =
                  !active && rawStatus === "in-progress" ? "paused" : rawStatus;
                return (
                  <motion.li
                    layout="position"
                    key={item.id}
                    initial={reduce ? { opacity: 1 } : { opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={reduce ? { opacity: 0 } : { opacity: 0, y: -3 }}
                    transition={
                      reduce
                        ? { duration: 0 }
                        : {
                            opacity: { duration: 0.18, ease: EASE_OUT },
                            y: SPRING_LAYOUT,
                            layout: SPRING_LAYOUT,
                          }
                    }
                    className="flex min-h-9 items-center gap-2.5 rounded-xl px-1.5 py-1"
                  >
                    <TodoStatusIcon status={status} progress={item.progress} />
                    <span className="sr-only">{t(STATUS_MESSAGE[status])}: </span>
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate text-sm leading-5",
                        status === "pending" && "text-muted-foreground/65",
                        status === "in-progress" && "font-medium text-foreground",
                        status === "paused" && "text-foreground/85",
                        status === "completed" && "text-muted-foreground/60",
                        status === "cancelled" && "text-muted-foreground/55",
                      )}
                    >
                      <span
                        className={cn(
                          "relative inline-block max-w-full",
                          status === "in-progress" &&
                            "shimmer shimmer-speed-140 motion-reduce:animate-none",
                        )}
                      >
                        {item.title}
                        <motion.span
                          aria-hidden="true"
                          initial={false}
                          animate={{
                            scaleX: status === "completed" ? 1 : 0,
                            opacity: status === "completed" ? 1 : 0,
                          }}
                          transition={
                            reduce
                              ? { duration: 0 }
                              : { duration: 0.28, ease: EASE_OUT, delay: 0.06 }
                          }
                          className="absolute inset-x-0 top-1/2 h-px origin-left bg-current rtl:origin-right"
                        />
                      </span>
                    </span>
                    {item.detail ? (
                      <span className="shrink-0 text-sm text-muted-foreground/55">
                        {item.detail}
                      </span>
                    ) : null}
                  </motion.li>
                );
              })}
            </AnimatePresence>
            </ol>
          ) : (
            <p className="px-1.5 py-2 text-sm text-muted-foreground">
              {t("empty")}
            </p>
          )}
        </div>
      </motion.div>
      ) : null}
      </AnimatePresence>
    </ClipResizeFrame>
  );
}
