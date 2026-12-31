// Decorative line icons. Each is paired with a visible label.
const paths = {
  Overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  Profile: 'M3 4h18v16H3zM11 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0M6 16q3-5 6 0M15 9h3m-3 5h3',
  Images: 'M3 3h18v18H3zM3 17l5-5 4 4 5-6 4 5M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  Feeds: 'M4 4a16 16 0 0 1 16 16M4 10a10 10 0 0 1 10 10M7 18.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  Pages: 'M5 2h9l5 5v15H5zM14 2v6h5M9 12h6m-6 5h5',
  Links: 'M10 13a5 5 0 0 1 0-7l2-2a5 5 0 0 1 7 7l-2 2M14 11a5 5 0 0 1 0 7l-2 2a5 5 0 0 1-7-7l2-2',
  'Blog roll': 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  Contact: 'M2 5h20v14H2zM2 6l10 8L22 6',
  Mentions: 'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 8v6c0 5 6 2 6-2a10 10 0 1 0-5 8.66',
  People: 'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20c0-7 14-7 14 0M17 5q6 3 0 6m1 4q4 1 4 5',
  Backup: 'M12 2l8 3v6c0 6-4 9-8 11-4-2-8-5-8-11V5zM8.5 12l2.5 2.5 4.5-5',
  History: 'M3 5v5h5M3 10a9 9 0 1 1 1 7M12 7v6l4 2',
  Preview: 'M2 12Q12-3 22 12 12 27 2 12M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  Edit: 'M3 21l1-5L17 3q1-1 2 0l2 2q1 1 0 2L8 20zM15 5l4 4',
  External: 'M6 18 18 6M7 6h11v11',
  Menu: 'M3 5h18M3 12h18M3 19h18',
  Account: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21c0-9 16-9 16 0',
  Check: 'M4 12l5 5L20 6',
  Missing: 'M12 7v6m0 4v.1M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0',
}
export type Icon = keyof typeof paths
export const icon = (name: Icon) =>
  `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`
