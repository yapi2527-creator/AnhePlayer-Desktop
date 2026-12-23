/**
 * SearchPage — 滚动位置恢复工具
 *
 * 搜索页与详情页共用主内容滚动容器 `.l-app-shell__content`。
 * 进入详情页后容器高度会变化，直接同步设置 scrollTop 可能被浏览器夹到较小值，
 * 因此恢复时逐帧重试，直到目标位置可达或达到帧数上限。
 */

export const SEARCH_SCROLL_CONTAINER_SELECTOR = '.l-app-shell__content';

/** 恢复滚动最多重试的帧数（约 1 秒），等待虚拟列表撑开高度 */
const MAX_RESTORE_FRAMES = 60;

/** 从搜索页根节点向上解析主内容滚动容器 */
export function resolveSearchScrollContainer(root: HTMLElement | null): HTMLElement | null {
    if (!root) return null;
    return root.closest<HTMLElement>(SEARCH_SCROLL_CONTAINER_SELECTOR);
}

/**
 * 将滚动容器恢复到目标位置，返回取消函数。
 *
 * 若当前内容高度不足，会保留目标值并在后续帧继续尝试；
 * 到达目标附近、超过帧数上限或被取消时结束。
 */
export function restoreSearchScrollPosition(
    container: HTMLElement,
    target: number,
    onDone: () => void,
): () => void {
    let rafId: number | null = null;
    let cancelled = false;
    let attempts = 0;

    const step = () => {
        if (cancelled) return;
        attempts += 1;

        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        container.scrollTop = Math.min(target, maxScroll);

        if (Math.abs(container.scrollTop - target) <= 1 || attempts >= MAX_RESTORE_FRAMES) {
            rafId = null;
            onDone();
            return;
        }

        rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);

    return () => {
        cancelled = true;
        if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
        }
    };
}
