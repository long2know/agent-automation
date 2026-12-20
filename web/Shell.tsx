import {
  Avatar,
  Body1Strong,
  Breadcrumb,
  BreadcrumbButton,
  BreadcrumbDivider,
  BreadcrumbItem,
  Button,
  Caption1,
  Divider,
  makeStyles,
  mergeClasses,
  NavDrawer,
  NavDrawerBody,
  NavDrawerHeader,
  NavItem,
  NavSectionHeader,
  Tooltip,
  tokens,
} from "@fluentui/react-components";
import {
  AlertRegular,
  BotSparkleFilled,
  DismissRegular,
  NavigationRegular,
  PanelLeftRegular,
  SearchRegular,
} from "@fluentui/react-icons";
import { Fragment, Suspense, useEffect, useRef, useState } from "react";
import {
  Link,
  matchPath,
  Navigate,
  Route,
  Routes,
  useHref,
  useLinkClickHandler,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { Boundary } from "./Boundary";
import { CommandPalette } from "./CommandPalette";
import { useMedia } from "./media";
import { type Destination, destinations, routePattern } from "./routes";
import { useSession } from "./session";
import { Loading, Page } from "./surfaces";

const bar = {
  minHeight: "3.75rem",
  display: "flex",
  alignItems: "center",
  gap: tokens.spacingHorizontalS,
  padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalL}`,
  backgroundColor: tokens.colorNeutralBackground1,
  borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
} as const;

const useStyles = makeStyles({
  shell: {
    display: "flex",
    height: "100dvh",
    overflow: "hidden",
    backgroundColor: tokens.colorNeutralBackground2,
  },
  skip: {
    position: "absolute",
    transform: "translateY(-150%)",
    zIndex: 1,
    padding: tokens.spacingHorizontalM,
    backgroundColor: tokens.colorNeutralBackground1,
    ":focus": { transform: "none" },
  },
  navigation: {
    width: "min(15rem, 92vw)",
    backgroundColor: tokens.colorNeutralBackground1,
    borderInlineEndStyle: "solid",
    borderInlineEndColor: tokens.colorNeutralStroke2,
    borderInlineEndWidth: tokens.strokeWidthThin,
  },
  rail: { width: "4rem" },
  brandBar: { ...bar, justifyContent: "space-between" },
  brand: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalMNudge,
    color: tokens.colorNeutralForeground1,
    textDecorationLine: "none",
    whiteSpace: "nowrap",
  },
  mark: {
    display: "grid",
    placeItems: "center",
    width: "2rem",
    height: "2rem",
    borderRadius: tokens.borderRadiusLarge,
    color: tokens.colorNeutralForegroundOnBrand,
    backgroundImage: `linear-gradient(135deg, ${tokens.colorBrandBackground}, ${tokens.colorBrandBackgroundPressed})`,
    fontSize: tokens.fontSizeBase600,
  },
  navBody: { padding: `${tokens.spacingVerticalS} ${tokens.spacingHorizontalS} ${tokens.spacingVerticalL}` },
  group: { marginBlockStart: tokens.spacingVerticalS, color: tokens.colorNeutralForeground2 },
  item: {
    backgroundColor: tokens.colorSubtleBackground,
    minHeight: "2rem",
    ":hover": { backgroundColor: tokens.colorSubtleBackgroundHover },
    "&[aria-current=page]": {
      backgroundColor: tokens.colorBrandBackground2,
      color: tokens.colorBrandForeground2,
    },
  },
  itemIcon: { fontSize: tokens.fontSizeBase500 },
  compactItem: { justifyContent: "center", paddingInline: tokens.spacingHorizontalXS },
  workspace: { display: "flex", flexDirection: "column", minWidth: 0, flex: 1 },
  header: {
    ...bar,
    "@media (max-width: 48rem)": {
      paddingInline: tokens.spacingHorizontalS,
      gap: tokens.spacingHorizontalXS,
    },
  },
  crumbs: {
    display: "flex",
    minWidth: 0,
    flex: 1,
    overflow: "hidden",
    whiteSpace: "nowrap",
    "@media (max-width: 48rem)": { display: "none" },
  },
  current: {
    flex: 1,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    "@media (min-width: 48.01rem)": { display: "none" },
  },
  search: {
    width: "min(24vw, 21rem)",
    justifyContent: "flex-start",
    backgroundColor: tokens.colorNeutralBackground2,
    color: tokens.colorNeutralForeground2,
  },
  shortcut: {
    marginInlineStart: "auto",
    fontFamily: tokens.fontFamilyBase,
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
  },
  name: {
    marginInlineStart: tokens.spacingHorizontalS,
    maxWidth: "10rem",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    overflow: "hidden",
    "@media (max-width: 68rem)": { display: "none" },
  },
  main: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: "auto",
    padding: tokens.spacingHorizontalXXL,
    "@media (max-width: 68rem)": { padding: tokens.spacingHorizontalXL },
    "@media (max-width: 48rem)": { padding: tokens.spacingHorizontalM },
  },
  content: { width: "100%", maxWidth: "108rem", marginInline: "auto", minWidth: 0 },
});

function NavigationLink({ route, rail, close }: { route: Destination; rail: boolean; close: () => void }) {
  const styles = useStyles();
  const handle = useLinkClickHandler(route.path);
  const href = useHref(route.path);
  const Icon = route.icon;
  const link = (
    <NavItem
      as="a"
      href={href}
      value={route.path}
      icon={<Icon className={styles.itemIcon} />}
      aria-label={route.label}
      className={mergeClasses(styles.item, rail && styles.compactItem)}
      onClick={(event) => {
        handle(event);
        if (event.defaultPrevented) close();
      }}
    >
      {!rail && route.label}
    </NavItem>
  );
  return rail ? (
    <Tooltip relationship="label" content={route.label} positioning="after">
      {link}
    </Tooltip>
  ) : (
    link
  );
}

function Crumbs({ current }: { current?: Destination }) {
  const styles = useStyles();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const detail = current?.detail && matchPath(`${current.path}/:id`, pathname) ? current.detail : undefined;
  const title = detail ?? current?.label ?? "Not found";
  return (
    <>
      <div className={styles.crumbs}>
        <Breadcrumb aria-label="Breadcrumb">
          {current?.path !== "/" && (
            <>
              <BreadcrumbItem>
                <BreadcrumbButton onClick={() => navigate("/")}>Dashboard</BreadcrumbButton>
              </BreadcrumbItem>
              <BreadcrumbDivider />
            </>
          )}
          {detail && current && (
            <>
              <BreadcrumbItem>
                <BreadcrumbButton onClick={() => navigate(current.path)}>{current.label}</BreadcrumbButton>
              </BreadcrumbItem>
              <BreadcrumbDivider />
            </>
          )}
          <BreadcrumbItem>
            <Body1Strong aria-current="page">{title}</Body1Strong>
          </BreadcrumbItem>
        </Breadcrumb>
      </div>
      <Body1Strong className={styles.current}>{title}</Body1Strong>
    </>
  );
}

export function Shell() {
  const styles = useStyles();
  const { user } = useSession();
  const { pathname, search } = useLocation();
  const skip = useHref({ pathname, search, hash: "#main" });
  const navigate = useNavigate();
  const mobile = useMedia("(max-width: 55rem)");
  const small = useMedia("(max-width: 48rem)");
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const main = useRef<HTMLElement>(null);
  const previousPath = useRef(pathname);
  const routes = destinations.filter((route) => !route.admin || user.admin);
  const current = routes.find((route) => matchPath(routePattern(route), pathname));
  const rail = !mobile && collapsed;
  const toggleLabel = mobile ? "Open navigation" : rail ? "Expand navigation" : "Collapse navigation";

  useEffect(() => {
    const title =
      current?.detail && matchPath(`${current.path}/:id`, pathname) ? current.detail : current?.label;
    document.title = `${title ?? "Not found"} · Agent Automation`;
    if (previousPath.current !== pathname) main.current?.focus({ preventScroll: true });
    previousPath.current = pathname;
    main.current?.scrollTo(0, 0);
    setOpen(false);
  }, [current, pathname]);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen(false);
        setSearching(true);
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  return (
    <div className={styles.shell}>
      <a href={skip} className={styles.skip}>
        Skip to content
      </a>
      <NavDrawer
        id="navigation"
        aria-label="Main navigation"
        className={mergeClasses(styles.navigation, rail && styles.rail)}
        selectedValue={current?.path ?? ""}
        type={mobile ? "overlay" : "inline"}
        open={!mobile || open}
        density={mobile ? "medium" : "small"}
        onOpenChange={(_, data) => setOpen(data.open)}
      >
        <NavDrawerHeader className={styles.brandBar}>
          <Link
            to="/"
            className={styles.brand}
            aria-label="Agent Automation home"
            onClick={() => setOpen(false)}
          >
            <span className={styles.mark}>
              <BotSparkleFilled aria-hidden />
            </span>
            {!rail && <Body1Strong>Agent Automation</Body1Strong>}
          </Link>
          {mobile && (
            <Button
              appearance="subtle"
              aria-label="Close navigation"
              icon={<DismissRegular />}
              onClick={() => setOpen(false)}
            />
          )}
        </NavDrawerHeader>
        <NavDrawerBody className={styles.navBody}>
          {routes.map((route, index) => (
            <Fragment key={route.path}>
              {route.section !== routes[index - 1]?.section &&
                (rail ? (
                  <Divider />
                ) : (
                  <NavSectionHeader className={styles.group}>{route.section}</NavSectionHeader>
                ))}
              <NavigationLink route={route} rail={rail} close={() => setOpen(false)} />
            </Fragment>
          ))}
        </NavDrawerBody>
      </NavDrawer>
      <div className={styles.workspace}>
        <header className={styles.header}>
          <Tooltip relationship="label" content={toggleLabel}>
            <Button
              aria-label={toggleLabel}
              aria-expanded={mobile ? open : !rail}
              aria-controls="navigation"
              appearance="subtle"
              icon={mobile ? <NavigationRegular /> : <PanelLeftRegular />}
              onClick={() => (mobile ? setOpen(true) : setCollapsed(!collapsed))}
            />
          </Tooltip>
          <Crumbs current={current} />
          <Button
            className={small ? undefined : styles.search}
            aria-label="Search and commands"
            aria-keyshortcuts="Control+K Meta+K"
            appearance={small ? "subtle" : "secondary"}
            icon={<SearchRegular />}
            onClick={() => setSearching(true)}
          >
            {!small && (
              <>
                Search<kbd className={styles.shortcut}>Ctrl K</kbd>
              </>
            )}
          </Button>
          <Tooltip relationship="label" content="Notifications">
            <Button
              appearance="subtle"
              aria-label="Open notifications"
              icon={<AlertRegular />}
              onClick={() => navigate("/notifications")}
            />
          </Tooltip>
          <Tooltip relationship="label" content={`Settings for ${user.name}`}>
            <Button
              appearance="subtle"
              aria-label={`Settings for ${user.name}`}
              onClick={() => navigate("/settings")}
            >
              <Avatar name={user.name} size={28} color="brand" />
              <Caption1 className={styles.name}>{user.name}</Caption1>
            </Button>
          </Tooltip>
        </header>
        <main className={styles.main} id="main" tabIndex={-1} ref={main}>
          <div className={styles.content}>
            <Boundary key={current?.path}>
              <Suspense fallback={<Loading label={`Opening ${current?.label ?? "page"}…`} />}>
                <Routes>
                  {routes.map((route) => (
                    <Route key={route.path} path={routePattern(route)} element={route.element} />
                  ))}
                  <Route path="/dashboard" element={<Navigate replace to="/" />} />
                  <Route
                    path="*"
                    element={
                      <Page
                        title="Page not found"
                        description="This page is unavailable or you don’t have access."
                      >
                        <div>
                          <Button appearance="primary" onClick={() => navigate("/")}>
                            Go to dashboard
                          </Button>
                        </div>
                      </Page>
                    }
                  />
                </Routes>
              </Suspense>
            </Boundary>
          </div>
        </main>
      </div>
      {searching && <CommandPalette routes={routes} close={() => setSearching(false)} />}
    </div>
  );
}
