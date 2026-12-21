/**
 * The client entry imports this first, so its mark is the first thing any
 * of Hearth's modules does in the browser: the startup JavaScript has
 * arrived and been parsed, and module initialization begins. A production
 * build keeps that order (`strictExecutionOrder` in vite.config.ts).
 * Page timing reports it as the `modules_start` milestone.
 */
export const modulesStartMark = "kiln:modules_start"

if (typeof window !== "undefined") performance.mark(modulesStartMark)
