/* The built-in cURL preview renders authenticated request headers verbatim. */
window.SwaggerUIBundle({
  dom_id: '#swagger-ui',
  url: '/openapi.json',
  layout: 'BaseLayout',
  deepLinking: true,
  persistAuthorization: false,
  validatorUrl: null,
  requestSnippetsEnabled: false,
  plugins: [() => ({ wrapComponents: { curl: () => () => null } })]
});
