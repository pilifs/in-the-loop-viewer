/**
 * Styles for pages that must stand alone, when the site's own files or data may be what failed. They go in
 * style attributes, which the content security policy allows where it refuses a <style> element.
 */
export const PLAIN = {
  body: 'font-family: Georgia, serif; background: #fbfaf4; max-width: 640px; margin: 64px auto; padding: 0 20px; color: #142f29; line-height: 1.5',
  h1: 'font-size: 28px; font-weight: 400',
  link: 'color: #096853',
};
