// Command kiln-storage-gate is one private S3 gateway per Relay. Apps
// authenticate with their local key. Only the gateway signs upstream.
package main

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
)

const bucket = "kiln-data"

type gate struct {
	store           *store
	public, private *http.Client
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "health" {
		c, err := net.DialTimeout("tcp", "127.0.0.1:9000", time.Second)
		if err != nil {
			os.Exit(1)
		}
		c.Close()
		return
	}
	raw, err := os.ReadFile("/run/key")
	if err != nil {
		log.Fatal("missing storage key")
	}
	key, err := hex.DecodeString(string(raw))
	if err != nil || len(key) != 32 {
		log.Fatal("invalid storage key")
	}
	s := &store{path: "/run/grants/state", key: key}
	if _, err = s.load(); err != nil {
		log.Fatal("invalid storage state")
	}
	server := http.Server{Addr: ":9000", Handler: newGate(s), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second, ReadTimeout: 15 * time.Minute, WriteTimeout: 15 * time.Minute, MaxHeaderBytes: 16384}
	log.Fatal(server.ListenAndServe())
}

func newGate(s *store) *gate {
	return &gate{s, bucketClient(false), bucketClient(true)}
}

// A signing-key cache keyed only by access ID can span two providers or a rotation.
func signer() *v4.Signer {
	return v4.NewSigner(func(o *v4.SignerOptions) { o.DisableURIPathEscaping = true })
}

// Check the actual dial target, including after DNS changes. A private
// destination must never lend a pooled connection to a public one.
func bucketClient(private bool) *http.Client {
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	if !private {
		dialer.Control = func(_, address string, _ syscall.RawConn) error {
			target, err := netip.ParseAddrPort(address)
			if err != nil || !publicAddress(target.Addr().Unmap()) {
				return errors.New("non-public storage address")
			}
			return nil
		}
	}
	transport := &http.Transport{DialContext: dialer.DialContext, DisableCompression: true, MaxIdleConnsPerHost: 32, MaxConnsPerHost: 128, IdleConnTimeout: 90 * time.Second, TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 90 * time.Second}
	return &http.Client{Transport: transport, Timeout: 15 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}
func publicAddress(ip netip.Addr) bool {
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, prefix := range []string{"0.0.0.0/8", "100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "::/96", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/32", "2001:10::/28", "2001:db8::/32", "2002::/16", "fec0::/10"} {
		if netip.MustParsePrefix(prefix).Contains(ip) {
			return false
		}
	}
	return true
}

func failure(w http.ResponseWriter, status int) {
	code := map[int]string{400: "InvalidRequest", 403: "AccessDenied", 404: "NoSuchKey", 416: "InvalidRange", 503: "ServiceUnavailable"}[status]
	if code == "" {
		code = "InternalError"
	}
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	io.WriteString(w, "<Error><Code>"+code+"</Code><Message>"+code+"</Message></Error>")
}

func relative(key string) bool {
	if !utf8.ValidString(key) || strings.HasPrefix(key, "/") || strings.ContainsAny(key, "%\\") || strings.Contains(key, "//") {
		return false
	}
	for _, ch := range key {
		if ch < 32 || ch == 127 {
			return false
		}
	}
	for _, part := range strings.Split(key, "/") {
		if part == "." || part == ".." {
			return false
		}
	}
	return true
}

// Build an allowlisted S3 request from scratch. A caller never chooses a
// provider, bucket, ACL, encryption setting or version ID.
func target(g grant, method, key string, q url.Values) (*url.URL, bool) {
	d := g.provider
	u, err := url.Parse(d.Endpoint)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || !relative(key) {
		return nil, false
	}
	base := "/"
	if d.ForcePathStyle {
		base += d.Bucket + "/"
	} else {
		u.Host = d.Bucket + "." + u.Host
	}
	root := g.Path + "/"
	params := url.Values{}
	if key == "" {
		if method != "GET" {
			return nil, false
		}
		prefix := strings.TrimPrefix(q.Get("prefix"), "/")
		if !relative(prefix) {
			return nil, false
		}
		params.Set("prefix", root+prefix)
		params.Set("list-type", "2")
		if delimiter := q.Get("delimiter"); delimiter != "" {
			if delimiter != "/" {
				return nil, false
			}
			params.Set("delimiter", delimiter)
		}
		if value := q.Get("max-keys"); value != "" {
			n, err := strconv.Atoi(value)
			if err != nil || n < 0 {
				return nil, false
			}
			params.Set("max-keys", strconv.Itoa(min(n, 1000)))
		}
		if marker := q.Get("marker"); marker != "" {
			if !relative(marker) {
				return nil, false
			}
			params.Set("start-after", root+marker)
		}
		if after := q.Get("start-after"); after != "" {
			if !relative(after) {
				return nil, false
			}
			params.Set("start-after", root+after)
		}
		if token := q.Get("continuation-token"); token != "" {
			params.Set("continuation-token", token)
		}
		u.Path = strings.TrimSuffix(base, "/")
		if u.Path == "" {
			u.Path = "/"
		}
	} else {
		if len(root+key) > 1024 {
			return nil, false
		}
		u.Path = base + root + key
		switch {
		case method == "POST" && q.Has("uploads"):
			params.Set("uploads", "")
		case q.Has("uploadId"):
			if q.Get("uploadId") == "" {
				return nil, false
			}
			params.Set("uploadId", q.Get("uploadId"))
			switch method {
			case "PUT":
				n, err := strconv.Atoi(q.Get("partNumber"))
				if err != nil || n < 1 || n > 10000 {
					return nil, false
				}
				params.Set("partNumber", strconv.Itoa(n))
			case "POST", "DELETE":
			default:
				return nil, false
			}
		case method == "HEAD" || method == "GET" || method == "DELETE" || method == "PUT":
		default:
			return nil, false
		}
	}
	u.RawPath = strings.ReplaceAll(escape(u.Path), "%2F", "/")
	u.RawQuery = params.Encode()
	return u, true
}

// Reject an unsupported S3 operation instead of silently changing its
// meaning. In particular, deleting tags must never delete the object.
func supportedQuery(method, key string, q url.Values) bool {
	q.Del("x-id") // AWS SDK operation hint, never forwarded
	if key == "" {
		if method == "HEAD" {
			return len(q) == 0
		}
		if method != "GET" {
			return false
		}
		if q.Has("location") {
			return len(q) == 1 && q.Get("location") == ""
		}
		for k := range q {
			switch k {
			case "list-type":
				if q.Get(k) != "2" {
					return false
				}
			case "fetch-owner":
				if q.Get(k) != "true" && q.Get(k) != "false" {
					return false
				}
			case "encoding-type":
				if q.Get(k) != "url" {
					return false
				}
			case "prefix", "delimiter", "max-keys", "marker", "start-after", "continuation-token":
			default:
				return false
			}
		}
		return true
	}
	switch {
	case q.Has("uploads"):
		return method == "POST" && len(q) == 1 && q.Get("uploads") == ""
	case q.Has("uploadId"):
		if method == "PUT" {
			return len(q) == 2 && q.Has("partNumber")
		}
		return len(q) == 1 && (method == "DELETE" || method == "POST")
	default:
		return len(q) == 0
	}
}

// Tempo marks compacted blocks with a server-side copy of their metadata.
// Resolve the virtual source independently of the target, within the same
// grant. Never pass through a provider bucket, version or multipart range.
func copySource(r *http.Request, g grant, q url.Values, signed string) (string, bool) {
	values := r.Header.Values("X-Amz-Copy-Source")
	if len(values) == 0 {
		return "", true
	}
	if len(values) != 1 || r.Method != "PUT" || r.ContentLength != 0 || len(q) != 0 || !strings.Contains(";"+signed+";", ";x-amz-copy-source;") {
		return "", false
	}
	path, err := url.PathUnescape(values[0])
	key, ok := strings.CutPrefix(strings.TrimPrefix(path, "/"), bucket+"/")
	if err != nil || !ok || key == "" || !relative(key) || strings.ContainsAny(key, "?#") || len(g.Path)+1+len(key) > 1024 {
		return "", false
	}
	return "/" + g.provider.Bucket + "/" + strings.ReplaceAll(escape(g.Path+"/"+key), "%2F", "/"), true
}

func (g *gate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	fields := authorization.FindStringSubmatch(r.Header.Get("Authorization"))
	if fields == nil {
		failure(w, 403)
		return
	}
	access, ok := g.store.lookup(fields[1])
	if !ok || !authenticated(r, fields, access.Secret, time.Now()) || access.ReadOnly && (r.Method != "GET" && r.Method != "HEAD") {
		failure(w, 403)
		return
	}
	for name := range r.Header {
		lower := strings.ToLower(name)
		if strings.HasPrefix(lower, "if-") || strings.HasPrefix(lower, "x-amz-copy-source-") {
			failure(w, 400)
			return
		}
	}
	if r.Header.Get("X-Amz-Content-Sha256") == streaming {
		if r.Method != "PUT" || !decodeUpload(r, fields, access.Secret) {
			failure(w, 400)
			return
		}
	}
	if (r.Method != "PUT" && r.Method != "POST" && r.ContentLength != 0) || r.ContentLength < 0 || strings.Contains(r.Header.Get("Content-Encoding"), "aws-chunked") {
		failure(w, 400)
		return
	}
	key, ok := strings.CutPrefix(r.URL.Path, "/"+bucket+"/")
	if r.URL.Path == "/"+bucket {
		key = ""
	} else if !ok {
		failure(w, 403)
		return
	}
	q := r.URL.Query()
	if !supportedQuery(r.Method, key, q) {
		failure(w, 400)
		return
	}
	if key == "" && r.Method == "HEAD" {
		w.WriteHeader(200)
		return
	}
	if key == "" && r.Method == "GET" && q.Has("location") {
		w.Header().Set("Content-Type", "application/xml")
		io.WriteString(w, "<LocationConstraint>us-east-1</LocationConstraint>")
		return
	}
	u, ok := target(access, r.Method, key, q)
	if !ok {
		failure(w, 400)
		return
	}
	source, ok := copySource(r, access, q, fields[3])
	if !ok {
		failure(w, 400)
		return
	}
	res, err := g.forward(r.Context(), access.provider, r, u, source)
	if err != nil {
		failure(w, 503)
		return
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		// Keep diagnostics independent of provider error bodies, keys and URLs.
		if res.StatusCode != http.StatusNotFound && res.StatusCode != http.StatusRequestedRangeNotSatisfiable {
			log.Printf("upstream storage request failed: method=%s status=%d", r.Method, res.StatusCode)
		}
		if res.StatusCode >= 400 {
			failure(w, res.StatusCode)
		} else {
			failure(w, 502)
		}
		return
	}
	switch {
	case key == "":
		list(w, q, res.Body, access.Path+"/")
	case source != "":
		copyResult(w, res.Body)
	case r.Method == "POST":
		multipart(w, key, res.Body, q.Has("uploads"))
	default:
		for _, name := range []string{"ETag", "Content-Length", "Content-Range", "Last-Modified", "Accept-Ranges"} {
			if value := res.Header.Get(name); value != "" {
				w.Header().Set(name, value)
			}
		}
		w.WriteHeader(res.StatusCode)
		if r.Method != "HEAD" {
			if _, err = io.Copy(w, res.Body); err != nil {
				panic(http.ErrAbortHandler)
			}
		}
	}
}

func (g *gate) forward(ctx context.Context, d destination, r *http.Request, u *url.URL, source string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, r.Method, u.String(), nil)
	if err != nil {
		return nil, err
	}
	if r.Method == "PUT" || r.Method == "POST" {
		req.ContentLength = r.ContentLength
		if r.ContentLength > 0 {
			req.Body = r.Body
		}
	}
	if source != "" {
		req.Header.Set("X-Amz-Copy-Source", source)
	}
	if r.Method == "GET" && r.Header.Get("Range") != "" {
		req.Header.Set("Range", r.Header.Get("Range"))
	}
	hash := r.Header.Get("X-Amz-Content-Sha256")
	req.Header.Set("X-Amz-Content-Sha256", hash)
	err = signer().SignHTTP(ctx, aws.Credentials{AccessKeyID: d.AccessKeyID, SecretAccessKey: d.SecretAccessKey}, req, hash, "s3", d.Region, time.Now())
	if err != nil {
		return nil, err
	}
	client := g.public
	if d.AllowPrivateNetwork {
		client = g.private
	}
	return client.Do(req)
}
