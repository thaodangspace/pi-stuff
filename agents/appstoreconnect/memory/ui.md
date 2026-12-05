# UI map

Where controls live. Labels, tab names, button order, shadow roots, viewport and
scrolling requirements. No page data.

- Account menu (top right) only becomes clickable at viewport >= 1440x900; at
  ~1060 px wide the element is 0x0 and a Playwright click times out.
- Account menu lives inside `amp-nav` > `user-profile` shadow roots, so read it
  via shadowRoot traversal, not plain selectors.
- Account menu items in order: name, email, "Edit Profile", account line,
  "App Store Connect Help", "Sign Out". Single-team accounts have no
  team/provider switcher.
- Save confirmation appears as a short toast; re-read the field before saving
  again (a second blind save duplicates metadata edits).
- Deep links are slow SPAs on first load: wait for the spinner instead of
  re-navigating.
