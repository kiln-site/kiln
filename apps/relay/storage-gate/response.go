package main

import (
	"encoding/xml"
	"io"
	"net/http"
	"net/url"
	"strings"
)

type fileOwner struct{ ID string }

type file struct {
	Owner    *fileOwner `xml:",omitempty"`
	Name     string     `xml:"Key"`
	Size     int64
	ETag     string
	Modified string `xml:"LastModified"`
}

type listing struct {
	XMLName               xml.Name `xml:"ListBucketResult"`
	Name, Prefix          string
	EncodingType          string `xml:",omitempty"`
	Delimiter             string `xml:",omitempty"`
	ContinuationToken     string `xml:",omitempty"`
	NextContinuationToken string `xml:",omitempty"`
	NextMarker            string `xml:",omitempty"`
	IsTruncated           bool
	MaxKeys, KeyCount     int
	Contents              []file
	CommonPrefixes        []folder
}
type folder struct{ Prefix string }

func list(w http.ResponseWriter, q url.Values, body io.Reader, root string) {
	var page listing
	if xml.NewDecoder(io.LimitReader(body, 16<<20)).Decode(&page) != nil {
		failure(w, 502)
		return
	}
	encode := func(v string) string {
		if q.Get("encoding-type") == "url" {
			return strings.ReplaceAll(escape(v), "%2F", "/")
		}
		return v
	}
	result := listing{Name: bucket, Prefix: encode(q.Get("prefix")), Delimiter: q.Get("delimiter"), IsTruncated: page.IsTruncated, MaxKeys: page.MaxKeys}
	if q.Get("encoding-type") == "url" {
		result.EncodingType = "url"
	}
	last := ""
	for _, f := range page.Contents {
		if !strings.HasPrefix(f.Name, root) {
			failure(w, 502)
			return
		}
		name := strings.TrimPrefix(f.Name, root)
		last = max(last, name)
		f.Name = encode(name)
		// Tempo asks for object owners. Never expose provider account metadata.
		f.Owner = nil
		if q.Get("fetch-owner") == "true" {
			f.Owner = &fileOwner{ID: bucket}
		}
		result.Contents = append(result.Contents, f)
	}
	for _, folderEntry := range page.CommonPrefixes {
		if !strings.HasPrefix(folderEntry.Prefix, root) {
			failure(w, 502)
			return
		}
		name := strings.TrimPrefix(folderEntry.Prefix, root)
		last = max(last, name)
		result.CommonPrefixes = append(result.CommonPrefixes, folder{encode(name)})
	}
	result.KeyCount = len(result.CommonPrefixes) + len(result.Contents)
	if q.Get("list-type") == "2" {
		result.ContinuationToken = q.Get("continuation-token")
		result.NextContinuationToken = page.NextContinuationToken
	} else if result.IsTruncated {
		result.NextMarker = encode(last)
	}
	w.Header().Set("Content-Type", "application/xml")
	xml.NewEncoder(w).Encode(result)
}

// Echo only the virtual bucket and the caller's key. A Complete response
// can carry an S3 error even when the provider returned HTTP 200.
func multipart(w http.ResponseWriter, key string, body io.Reader, creating bool) {
	result := struct {
		XMLName     xml.Name
		Bucket, Key string
		UploadId    string `xml:",omitempty"`
		ETag        string `xml:",omitempty"`
	}{}
	expected := "CompleteMultipartUploadResult"
	if creating {
		expected = "InitiateMultipartUploadResult"
	}
	if xml.NewDecoder(io.LimitReader(body, 65536)).Decode(&result) != nil || result.XMLName.Local != expected || (creating && result.UploadId == "") || (!creating && result.ETag == "") {
		failure(w, 502)
		return
	}
	result.Bucket = bucket
	result.Key = key
	w.Header().Set("Content-Type", "application/xml")
	xml.NewEncoder(w).Encode(result)
}

// CopyObject may report failure inside an HTTP 200 response.
func copyResult(w http.ResponseWriter, body io.Reader) {
	var result struct {
		XMLName            xml.Name `xml:"CopyObjectResult"`
		LastModified, ETag string
	}
	if xml.NewDecoder(io.LimitReader(body, 65536)).Decode(&result) != nil || result.ETag == "" {
		failure(w, 502)
		return
	}
	w.Header().Set("Content-Type", "application/xml")
	xml.NewEncoder(w).Encode(result)
}
