import type { ReactElement, Ref } from "react";
import { isThemePreference, type ThemePreference } from "../hooks/useTheme";
import {
  CloseIcon,
  MenuIcon,
  SearchIcon,
  SettingsIcon,
  SparklesIcon,
  TasksLogoIcon,
} from "./Icons";

interface HeaderProps {
  readonly searchQuery: string;
  readonly onSearchQueryChange: (query: string) => void;
  readonly themePreference: ThemePreference;
  readonly onThemePreferenceChange: (theme: ThemePreference) => void;
  readonly isSidebarOpen: boolean;
  readonly onToggleSidebar: () => void;
  readonly menuButtonRef?: Ref<HTMLButtonElement>;
  readonly isAssistantOpen: boolean;
  readonly onToggleAssistant: () => void;
  readonly assistantButtonRef?: Ref<HTMLButtonElement>;
  readonly onOpenSettings: () => void;
  readonly settingsButtonRef?: Ref<HTMLButtonElement>;
  readonly inert?: boolean;
}

export function Header({
  searchQuery,
  onSearchQueryChange,
  themePreference,
  onThemePreferenceChange,
  isSidebarOpen,
  onToggleSidebar,
  menuButtonRef,
  isAssistantOpen,
  onToggleAssistant,
  assistantButtonRef,
  onOpenSettings,
  settingsButtonRef,
  inert = false,
}: HeaderProps): ReactElement {
  return (
    <header className="app-header" inert={inert}>
      <div className="header-brand">
        <button
          ref={menuButtonRef}
          type="button"
          className="icon-button menu-toggle-button"
          onClick={onToggleSidebar}
          aria-label="Toggle navigation drawer"
          aria-expanded={isSidebarOpen}
          aria-controls="app-sidebar"
        >
          <MenuIcon />
        </button>
        <TasksLogoIcon />
        <h1>Tasks</h1>
      </div>

      <search className="header-search-wrap" aria-label="Search tasks">
        <form className="header-search" onSubmit={(event) => event.preventDefault()}>
          <SearchIcon className="header-search-icon" />
          <input
            id="task-search-input"
            name="search"
            type="search"
            autoComplete="off"
            className="header-search-input"
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            placeholder="Search tasks"
            aria-label="Search tasks"
          />
          {searchQuery ? (
            <button
              type="button"
              className="icon-button icon-button-sm"
              onClick={() => onSearchQueryChange("")}
              aria-label="Clear search"
            >
              <CloseIcon size={16} />
            </button>
          ) : null}
        </form>
      </search>

      <div className="header-actions">
        <div className="theme-selector">
          <label htmlFor="theme-select">Theme</label>
          <select
            id="theme-select"
            value={themePreference}
            onChange={(event) => {
              const value = event.target.value;
              if (isThemePreference(value)) {
                onThemePreferenceChange(value);
              }
            }}
          >
            <option value="light">Light</option>
            <option value="dark">Dark</option>
            <option value="system">System</option>
          </select>
        </div>
        <button
          ref={assistantButtonRef}
          type="button"
          className={`icon-button ${isAssistantOpen ? "icon-button--active" : ""}`}
          onClick={onToggleAssistant}
          aria-label="Toggle AI Assistant"
          aria-expanded={isAssistantOpen}
          aria-controls="assistant-drawer"
          title="AI Assistant (Ctrl+J)"
        >
          <SparklesIcon />
        </button>
        <button
          ref={settingsButtonRef}
          type="button"
          className="icon-button"
          onClick={onOpenSettings}
          aria-label="Open settings"
          aria-haspopup="dialog"
          title="Settings"
        >
          <SettingsIcon />
        </button>
      </div>
    </header>
  );
}
