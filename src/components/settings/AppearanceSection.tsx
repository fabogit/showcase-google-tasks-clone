import type { ReactElement } from "react";
import { isThemePreference, type ThemePreference } from "../../hooks/useTheme";

export interface AppearanceSectionProps {
  readonly themePreference: ThemePreference;
  readonly onThemePreferenceChange: (theme: ThemePreference) => void;
  readonly onRefreshUsage: () => void;
}

export function AppearanceSection({
  themePreference,
  onThemePreferenceChange,
  onRefreshUsage,
}: AppearanceSectionProps): ReactElement {
  return (
    <section className="settings-modal-section" aria-labelledby="settings-appearance-heading">
      <h3 id="settings-appearance-heading">Appearance</h3>
      <div className="settings-row">
        <label htmlFor="settings-theme-select">Theme</label>
        <select
          id="settings-theme-select"
          className="settings-select"
          value={themePreference}
          onChange={(event) => {
            const value = event.target.value;
            if (isThemePreference(value)) {
              onThemePreferenceChange(value);
              onRefreshUsage();
            }
          }}
        >
          <option value="system">System</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </div>
    </section>
  );
}
