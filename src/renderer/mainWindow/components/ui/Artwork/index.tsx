import { type HTMLAttributes, type ReactNode, useCallback, useState, useEffect } from 'react';
import { cn } from '@common/cn';
import defaultCover from '@assets/imgs/album-cover.jpg';
import {
    getCachedSubsonicArtwork,
    isSubsonicCoverRef,
    resolveSubsonicArtwork,
} from '@infra/subsonic/renderer';
import './index.scss';

export type ArtworkSize = 'sm' | 'md' | 'lg' | 'xl' | 'auto';

export interface ArtworkProps extends HTMLAttributes<HTMLDivElement> {
    /** 封面图片 URL */
    src?: string;
    /** alt 文字 */
    alt?: string;
    /** 圆角档位：sm(8px) | md(12px) | lg(24px) */
    rounded?: 'sm' | 'md' | 'lg';
    /** 尺寸预设 */
    size?: ArtworkSize;
    /** 自定义占位内容（当无 src 时显示；默认为 album-cover.jpg） */
    fallback?: ReactNode;
    /** 悬浮覆盖层（如播放按钮） */
    overlay?: ReactNode;
}

const ARTWORK_SIZES: Record<ArtworkSize, number> = {
    sm: 48,
    md: 120,
    lg: 200,
    xl: 320,
    auto: 0, // 由内容撑开，CSS 中设置 max-width: 100%
};

const SUBSONIC_COVER_SIZES: Record<ArtworkSize, number> = {
    sm: 128,
    md: 240,
    lg: 320,
    xl: 512,
    auto: 300,
};

/**
 * Artwork — 原子组件
 *
 * 正方形封面容器，支持占位、hover overlay 与音乐服务器封面按需懒加载。
 * 加载失败时自动回退到默认封面图。
 */
export function Artwork({
    src,
    alt = '',
    rounded = 'md',
    size = 'md',
    fallback,
    overlay,
    className,
    style,
    ...rest
}: ArtworkProps) {
    const dimension = ARTWORK_SIZES[size] || '100%';
    const coverSize = SUBSONIC_COVER_SIZES[size];
    const isSubsonic = isSubsonicCoverRef(src);
    const cachedSubsonic = isSubsonic ? getCachedSubsonicArtwork(src, coverSize) : undefined;
    const [resolvedSubsonic, setResolvedSubsonic] = useState<{
        src: string;
        coverSize: number;
        url?: string;
    } | null>(() =>
        isSubsonic && src && cachedSubsonic ? { src, coverSize, url: cachedSubsonic } : null,
    );
    const [imgError, setImgError] = useState(false);

    // 音乐服务器封面随组件可见性按需拉取，滚出视口或切页时取消未开始的排队请求
    useEffect(() => {
        setImgError(false);
        if (!isSubsonic || !src) {
            setResolvedSubsonic(null);
            return;
        }
        const cached = getCachedSubsonicArtwork(src, coverSize);
        if (cached) {
            setResolvedSubsonic({ src, coverSize, url: cached });
            return;
        }
        const controller = new AbortController();
        void resolveSubsonicArtwork(src, { size: coverSize, signal: controller.signal }).then(
            (url) => {
                if (!controller.signal.aborted) {
                    setResolvedSubsonic({ src, coverSize, url });
                }
            },
        );
        return () => controller.abort();
    }, [src, isSubsonic, coverSize]);

    const handleImgError = useCallback(() => {
        setImgError(true);
    }, []);

    const classNames = cn('artwork', `artwork--${rounded}`, className);

    // 实际显示的图片源：音乐服务器封面先走缓存/异步解析，仅接受与当前 src 匹配的结果避免复用闪图
    const matchedSubsonic =
        resolvedSubsonic && resolvedSubsonic.src === src && resolvedSubsonic.coverSize === coverSize
            ? resolvedSubsonic.url
            : undefined;
    const effectiveSrc = isSubsonic ? (cachedSubsonic ?? matchedSubsonic) : src;
    const displaySrc = effectiveSrc && !imgError ? effectiveSrc : undefined;

    return (
        <div
            className={classNames}
            style={{ width: dimension, height: dimension, ...style }}
            {...rest}
        >
            {displaySrc ? (
                <img
                    className="artwork__img"
                    src={displaySrc}
                    alt={alt}
                    loading="lazy"
                    draggable={false}
                    onError={handleImgError}
                />
            ) : fallback ? (
                <div className="artwork__fallback">{fallback}</div>
            ) : (
                <img className="artwork__img" src={defaultCover} alt={alt} draggable={false} />
            )}
            {overlay && <div className="artwork__overlay">{overlay}</div>}
        </div>
    );
}

export default Artwork;
