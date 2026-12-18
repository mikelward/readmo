import { ViewTransition, useLayoutEffect, type ReactNode } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

// Slides each new screen in over the one it replaces: an eighth of the
// width plus a fade, 250 ms, as in newshacker and the Android apps (see
// SPEC.md *Screen transitions*; the CSS is in global.css). React starts the
// browser's view transition for navigations, which React Router runs in
// a transition.
//
// Keyed by the path so the old and new screens are separate snapshots
// (an exit and an enter): sharing one would morph the old scroll
// position into the new one, sliding the page vertically. Not by the
// history entry: a page that writes its state into the URL as you type
// would restart and slide on every change.
//
// Back and forward don't slide: on phones the browser draws its own
// back-swipe animation, which a second one would fight, and a forward
// slide on Back points the wrong way. React may still start a view
// transition for them, so the layout effect marks the page before the
// browser styles the new screen, and global.css turns the slide off.
export function PageTransition({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const navigationType = useNavigationType();
  const nav = navigationType === 'POP' ? 'history' : 'forward';
  useLayoutEffect(() => {
    document.documentElement.dataset.rmPageNav = nav;
  }, [nav, pathname]);
  return (
    <ViewTransition
      key={pathname}
      enter="rm-page-enter"
      exit="rm-page-exit"
      update="none"
      share="none"
    >
      {children}
    </ViewTransition>
  );
}
