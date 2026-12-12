package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

var authorization = regexp.MustCompile("^AWS4-HMAC-SHA256 Credential=([a-f0-9]{12})/([0-9]{8})/us-east-1/s3/aws4_request, *SignedHeaders=([a-z0-9;-]+), *Signature=([0-9a-f]{64})$")

func mac(key []byte, s string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(s))
	return h.Sum(nil)
}

func escape(s string) string {
	return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
}

// Only accept header-signed, path-style S3 requests for this virtual store.
// The local signature and all client headers end here.
func authenticated(r *http.Request, fields []string, secret string, now time.Time) bool {
	if fields == nil || secret == "" {
		return false
	}
	stamp := r.Header.Get("X-Amz-Date")
	when, err := time.Parse("20060102T150405Z", stamp)
	if err != nil || !strings.HasPrefix(stamp, fields[2]) || now.Sub(when).Abs() > 15*time.Minute {
		return false
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return false
	}
	for _, vs := range query {
		if len(vs) != 1 {
			return false
		}
	}
	var headers strings.Builder
	previous := ""
	host, date := false, false
	for _, name := range strings.Split(fields[3], ";") {
		if name <= previous {
			return false
		}
		previous = name
		values := r.Header.Values(name)
		switch name {
		case "host":
			values = []string{r.Host}
			host = true
		case "x-amz-date":
			date = true
		case "content-length":
			values = []string{fmt.Sprint(r.ContentLength)}
		}
		if len(values) == 0 {
			return false
		}
		headers.WriteString(name + ":")
		for i, v := range values {
			if i > 0 {
				headers.WriteString(",")
			}
			headers.WriteString(strings.Join(strings.Fields(v), " "))
		}
		headers.WriteString("\n")
	}
	if !host || !date {
		return false
	}
	hash := r.Header.Get("X-Amz-Content-Sha256")
	if hash != "UNSIGNED-PAYLOAD" && hash != streaming && len(hash) != 64 {
		return false
	}
	uri := strings.ReplaceAll(escape(r.URL.Path), "%2F", "/")
	canonical := strings.Join([]string{r.Method, uri, strings.ReplaceAll(query.Encode(), "+", "%20"), headers.String(), fields[3], hash}, "\n")
	scope := fields[2] + "/us-east-1/s3/aws4_request"
	msg := fmt.Sprintf("AWS4-HMAC-SHA256\n%s\n%s\n%x", stamp, scope, sha256.Sum256([]byte(canonical)))
	signature, _ := hex.DecodeString(fields[4])
	return hmac.Equal(signature, mac(signingKey(secret, scope), msg))
}

func signingKey(secret, scope string) []byte {
	key := []byte("AWS4" + secret)
	for _, part := range strings.Split(scope, "/") {
		key = mac(key, part)
	}
	return key
}
