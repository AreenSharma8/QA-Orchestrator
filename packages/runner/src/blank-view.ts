/** The AI's reason says it was shown an empty page: that is about the moment it looked, not about the site. */
export const sawBlankPage = (reason: string | undefined) => /\b(page|view|screen|screenshot|viewport)\b[^.]{0,40}\b(is|was|appears?|looks?|seems?|shows?)\b[^.]{0,20}\b(blank|empty|completely white)\b|\b(blank|empty) (page|view|screen|screenshot|viewport)\b/i.test(reason ?? "");
