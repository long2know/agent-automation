function encode(r) {
  // Keep the original path and query, but take the host only from nginx configuration.
  const url = "https://" + r.variables.server_name + r.variables.request_uri;
  return encodeURIComponent(url).replace(/[!'()*]/g, function (character) {
    return "%" + character.charCodeAt(0).toString(16).toUpperCase();
  });
}

export default { encode };
